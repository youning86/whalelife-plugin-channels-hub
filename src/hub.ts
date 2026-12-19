/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 父插件运行时（纯内存、平台无关）：
 *   去重 → 策略判定 → 限频 → 媒体两阶段收集 → 主插件媒体处理（图片/ASR/文件/视频占位）
 *   → 群历史上下文 → 生成 peer 与入站消息；出站经 prepareOutbound 套用 TTS 策略。
 * 子插件通过纯数据 RPC 调用这里，不传递任何回调或平台对象。
 */
import { randomUUID } from "node:crypto";
import {
  CHANNEL_IDS,
  CHANNEL_LABELS,
  adapterIdFor,
  type ChannelId,
  type ChannelPolicy,
  type HubAdapterReport,
  type HubAdapterView,
  type HubAttachment,
  type HubChannelSwitchInput,
  type HubDropReason,
  type HubImage,
  type HubInboundEvent,
  type HubIngestResult,
  type HubMuteView,
  type HubOutboundImage,
  type HubOutboundInput,
  type HubOutboundPlan,
  type HubRecentEvent,
  type HubRevokeInput,
  type HubRevokeResult,
  type HubSoftBlacklistView,
  type HubStatus,
  type HubSubmitInput,
} from "../shared/contract.ts";
import { ATTACHMENT_LIMIT_COUNT, AUDIO_LIMIT_BYTES, IMAGE_LIMIT_BYTES, IMAGE_LIMIT_COUNT, IMAGE_TOTAL_LIMIT_BYTES } from "../shared/media.ts";
import { sanitizeAccountId } from "../shared/accounts.ts";
import { cleanInboundText, formatQuoteBlock, parsePeer, safePreview, stripSourceLabels, truncateText } from "../shared/text.ts";
import {
  clonePolicy,
  cloneSettings,
  sanitizeSettings,
  type HubSettings,
} from "./config.ts";
import { processAttachments, type CacheMediaFn, type ReadMediaFn, type TranscribeFn } from "./media.ts";
import {
  MAX_HOST_TEXT,
  cleanIdentifier,
  decide,
  limitText,
  normalizeEvent,
  type NormalizedEvent,
} from "./policy.ts";
import { ChannelRouter } from "./router.ts";
import { renderTextImages } from "./text-image.ts";

type Logger = { info(message: string, detail?: unknown): void; warn(message: string, detail?: unknown): void; error(message: string, detail?: unknown): void };
type HistoryEntry = { at: number; who: string; text: string; messageId?: string };

export type SynthesizeFn = (input: { text: string }) => Promise<{ mime?: string; base64: string } | null>;

export type HubMediaServices = {
  transcribe?: TranscribeFn;
  synthesize?: SynthesizeFn;
  /** 「听说读写」omni 的「读」：处理文件/视频；失败由 processAttachments 捕获并回退缓存路径。 */
  read?: ReadMediaFn;
  /** 未处理媒体的本地缓存写入（data/media/）。 */
  cache?: CacheMediaFn;
};

type Ticket = {
  event: NormalizedEvent;
  policy: ChannelPolicy;
  expiresAt: number;
  activeInterject?: boolean;
};

type MuteEntry = {
  channel: ChannelId;
  account: string;
  conversationId: string;
  minutes: number;
  startedAt: number;
  until: number;
};

type SoftBlacklistEntry = {
  channel: ChannelId;
  account: string;
  senderId: string;
  startedAt: number;
  until: number;
  lastTriggerAt: number;
};

const SOFT_BLACKLIST_WINDOW_MS = 60_000;
const SEEN_LIMIT = 5000;
const SEEN_TTL_MS = 30 * 60 * 1000;
const RECENT_LIMIT = 50;
const HISTORY_KEYS_LIMIT = 2000;
const HISTORY_TEXT_CHARS = 200;
const TICKET_LIMIT = 500;

function mediaLimits(settings: HubSettings["media"]): { image: number; audio: number; file: number; video: number; maxAttachments: number } {
  return {
    image: IMAGE_LIMIT_BYTES,
    audio: AUDIO_LIMIT_BYTES,
    file: settings.maxFileBytes,
    video: Math.max(64 * 1024, Math.min(64 * 1024 * 1024, Math.floor(Number(settings.maxVideoBytes) || 32 * 1024 * 1024))),
    maxAttachments: Math.max(1, Math.min(ATTACHMENT_LIMIT_COUNT, Math.floor(Number(settings.maxAttachments) || ATTACHMENT_LIMIT_COUNT))),
  };
}

export function formatHistory(entries: HistoryEntry[]): string {
  const lines = entries.map((entry) => {
    const date = new Date(entry.at);
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return "[" + hh + ":" + mm + "] " + entry.who + "：" + entry.text;
  });
  return [
    "【群聊最近 " + entries.length + " 条，仅作上下文，不要逐条回复】",
    ...lines,
    "【以上是历史，下面是现在这条】",
  ].join("\n");
}

export type HubOptions = {
  settings: HubSettings;
  save?: (settings: HubSettings) => Promise<void>;
  logger?: Logger;
  now?: () => number;
  /** L2 Router 概率判定使用的随机源（测试可注入，默认 Math.random，应返回 [0,1)）。 */
  random?: () => number;
  /** 父插件可选媒体服务：ASR（transcribe）与 TTS（synthesize）；由宿主可选服务绑定注入。 */
  media?: HubMediaServices;
  /** 长回复转图片渲染函数（测试可注入；默认使用内置文字转 PNG 渲染器）。 */
  renderImage?: (text: string) => Buffer[];
  /** 策略保存后通知子插件重新读取 permission；缺省不通知。 */
  onPolicyChanged?: (channels: ChannelId[]) => void;
};

export class Hub {
  settings: HubSettings;
  #save: ((settings: HubSettings) => Promise<void>) | undefined;
  #logger: Logger | undefined;
  #now: () => number;
  #media: HubMediaServices | undefined;
  #renderImage: ((text: string) => Buffer[]) | undefined;
  #onPolicyChanged: ((channels: ChannelId[]) => void) | undefined;
  #router: ChannelRouter;
  /** Agent 通过 channels_hub_reply_mode 工具设置的一次性回复方式（会话/会话对象键 → 条目）。 */
  #replyModes = new Map<string, { mode: "text" | "voice"; at: number; keys: string[] }>();
  /** Agent 通过 channels_hub_quote_reply 工具设置的一次性引用回复标记（私聊默认不引用）。 */
  #replyQuotes = new Map<string, { at: number; keys: string[] }>();
  /** 群聊默认直发的一次性禁引用标记：非 @ 触发（回复/称呼/全量消息）、@ 触发但关闭 quoteOnMention、以及 L2 主动插话，不引用触发消息。 */
  #suppressQuotes = new Map<string, number>();
  /** Agent 通过 channels_hub_send_image 工具排队的本条回复出站图片（会话/会话对象键 → 条目）。 */
  #outboundImages = new Map<string, { images: HubOutboundImage[]; bytes: number; at: number; keys: string[] }>();
  /** 群聊暂时禁言（渠道 + 账号 + 群会话 → 到期时间）：禁言期间该群消息默认不触发（仍正常记入群历史缓存），到期自动解除。 */
  #mutes = new Map<string, MuteEntry>();
  /** 软黑名单（渠道 + 机器人账号 + 发送者账号 → 条目）：频繁 @ 机器人时降低触发频率且回复不引用，到期自动解除。 */
  #softBlacklist = new Map<string, SoftBlacklistEntry>();
  /** 60 秒滑动窗口内的群聊 @ 机器人时间戳（仅统计非管理员且通过策略判定的明确 @ 消息；渠道 + 机器人账号 + 发送者账号）。 */
  #mentionTimes = new Map<string, number[]>();
  #adapters = new Map<string, HubAdapterView>();
  #knownAccounts = new Map<ChannelId, Set<string>>();
  #seen = new Map<string, number>();
  #rates = new Map<string, number[]>();
  #histories = new Map<string, HistoryEntry[]>();
  #tickets = new Map<string, Ticket>();
  #stats = {
    total: 0,
    dispatched: 0,
    dropped: 0,
    byReason: {} as Record<string, number>,
    media: {
      submitted: 0, attachments: 0, images: 0, audio: 0, transcribed: 0, asrFailed: 0, asrSkipped: 0,
      videos: 0, files: 0, textFiles: 0, dropped: 0, recalled: 0, cached: 0,
    },
    tts: { requested: 0, synthesized: 0, failed: 0, noService: 0 },
    image: { converted: 0, pages: 0, failed: 0 },
    reconnects: {} as Record<string, number>,
  };
  #recent: HubRecentEvent[] = [];

  constructor(options: HubOptions) {
    this.settings = sanitizeSettings(options.settings);
    this.#save = options.save;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#media = options.media;
    this.#renderImage = options.renderImage;
    this.#onPolicyChanged = options.onPolicyChanged;
    this.#router = new ChannelRouter({ now: this.#now, random: options.random });
  }

  #policyFor(channel: ChannelId, account?: string): ChannelPolicy {
    const base = this.settings.channels[channel] ?? this.settings.defaults;
    const id = account === undefined ? null : sanitizeAccountId(account);
    const selected = id ? (this.settings.accounts[channel]?.[id] ?? base) : base;
    const effective = selected ?? this.settings.defaults;
    // 渠道级总开关（channels[channel].enabled）禁用时，对整个渠道生效，覆盖账号级 enabled=true 的旧配置。
    if (base.enabled === false && effective.enabled !== false) return { ...effective, enabled: false };
    return effective;
  }

  #noteAccount(channel: ChannelId, account: string): void {
    const id = sanitizeAccountId(account);
    if (!id) return;
    let set = this.#knownAccounts.get(channel);
    if (!set) { set = new Set(); this.#knownAccounts.set(channel, set); }
    if (set.size >= 200) {
      const oldest = set.keys().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(id);
  }

  policy(channel: ChannelId, account?: string): ChannelPolicy {
    if (!CHANNEL_IDS.includes(channel)) throw Error("未知渠道：" + String(channel));
    if (account !== undefined) {
      const id = sanitizeAccountId(account);
      if (!id) throw Error("账号 ID 无效：" + String(account));
      this.#noteAccount(channel, id);
    }
    return clonePolicy(this.#policyFor(channel, account));
  }

  async updateSettings(next: unknown): Promise<HubSettings> {
    const sanitized = sanitizeSettings(next);
    if (this.#save) await this.#save(sanitized);
    this.settings = sanitized;
    this.#router.reset();
    try { this.#onPolicyChanged?.([...CHANNEL_IDS]); }
    catch (error: any) { this.#logger?.warn("通知渠道策略变更失败", { error: String(error?.message ?? error) }); }
    return cloneSettings(sanitized);
  }

  /** 渠道级即时启停：只改 channels[channel].enabled，持久化并立刻广播策略变更（子插件权限/父插件入站判定立即生效）。 */
  async setChannelEnabled(input: HubChannelSwitchInput): Promise<ChannelPolicy> {
    if (!input || typeof input !== "object" || !CHANNEL_IDS.includes(input.channel)) throw Error("未知渠道");
    if (typeof input.enabled !== "boolean") throw Error("enabled 必须是布尔值");
    const next = sanitizeSettings(this.settings);
    next.channels[input.channel] = { ...next.channels[input.channel], enabled: input.enabled };
    if (this.#save) await this.#save(next);
    this.settings = next;
    this.#router.reset();
    try { this.#onPolicyChanged?.([input.channel]); }
    catch (error: any) { this.#logger?.warn("通知渠道策略变更失败", { error: String(error?.message ?? error) }); }
    return clonePolicy(this.settings.channels[input.channel]);
  }

  #record(
    channel: ChannelId,
    account: string,
    action: HubRecentEvent["action"],
    data: { reason?: string; kind?: "direct" | "group"; peer?: string; sender?: string; preview?: string },
  ) {
    const event: HubRecentEvent = {
      at: new Date(this.#now()).toISOString(),
      channel,
      account,
      action,
      ...(data.reason ? { reason: data.reason } : {}),
      ...(data.kind ? { kind: data.kind } : {}),
      ...(data.peer ? { peer: data.peer } : {}),
      ...(data.sender ? { sender: data.sender } : {}),
      ...(data.preview ? { preview: data.preview } : {}),
    };
    this.#recent.unshift(event);
    if (this.#recent.length > RECENT_LIMIT) this.#recent.length = RECENT_LIMIT;
  }

  #drop(
    event: { channel: ChannelId; account: string; kind?: "direct" | "group"; senderId?: string; text?: string },
    reason: HubDropReason,
    extra: { duplicate?: boolean; observed?: boolean } = {},
  ): HubIngestResult {
    this.#stats.dropped += 1;
    this.#stats.byReason[reason] = (this.#stats.byReason[reason] ?? 0) + 1;
    this.#record(event.channel, event.account, "drop", {
      reason,
      kind: event.kind,
      sender: event.senderId,
      preview: safePreview(event.text, 60),
    });
    return {
      action: "drop",
      channel: event.channel,
      account: event.account,
      reason,
      ...(extra.duplicate ? { duplicate: true } : {}),
      ...(extra.observed ? { observed: true } : {}),
    };
  }

  /** 记录一条“不触发但已进入群历史缓存”的结果：observed=true，便于子插件区分已观察消息与真正丢弃。 */
  #observedDrop(event: NormalizedEvent, reason: HubDropReason): HubIngestResult {
    const result = this.#drop(event, reason);
    return result.action === "drop" ? { ...result, observed: true } : result;
  }

  /** 群历史按渠道+账号+群会话保存；成员独立会话只影响 peer，不把同一群里的其他人排除在上下文外。 */
  #historyKey(event: NormalizedEvent): string {
    return event.channel + "\0" + event.account + "\0group:" + event.conversationId;
  }

  #remember(event: NormalizedEvent, text: string): void {
    const clean = truncateText(text.replace(/\s+/g, " ").trim(), HISTORY_TEXT_CHARS);
    if (!clean) return;
    const key = this.#historyKey(event);
    let list = this.#histories.get(key);
    if (!list) {
      list = [];
      this.#histories.set(key, list);
      if (this.#histories.size > HISTORY_KEYS_LIMIT) {
        const oldest = this.#histories.keys().next().value;
        if (oldest !== undefined) this.#histories.delete(oldest);
      }
    }
    list.push({ at: this.#now(), who: event.senderName || event.senderId, text: clean, messageId: event.messageId });
    if (list.length > 50) list.splice(0, list.length - 50);
  }

  #rateLimited(event: NormalizedEvent, policy: ChannelPolicy, isAdmin: boolean): boolean {
    if (isAdmin || policy.rateLimitMax <= 0) return false;
    const now = this.#now();
    const windowMs = policy.rateLimitWindowSec * 1000;
    const key = event.channel + "\0" + event.account + "\0" + event.senderId;
    const existing = this.#rates.get(key);
    if (!existing && this.#rates.size >= 5000) {
      const oldest = this.#rates.keys().next().value;
      if (oldest !== undefined) this.#rates.delete(oldest);
    }
    const list = (existing ?? []).filter((at) => at > now - windowMs);
    if (list.length >= policy.rateLimitMax) {
      this.#rates.set(key, list);
      return true;
    }
    list.push(now);
    this.#rates.set(key, list);
    return false;
  }

  #pruneTickets(): void {
    const now = this.#now();
    for (const [ticketId, ticket] of [...this.#tickets.entries()]) {
      if (ticket.expiresAt > now) continue;
      this.#tickets.delete(ticketId);
      try { this.#drop(ticket.event, "expired"); }
      catch { /* 统计失败不影响入站 */ }
    }
  }

  #reserveTicket(event: NormalizedEvent, policy: ChannelPolicy, activeInterject = false): string {
    this.#pruneTickets();
    while (this.#tickets.size >= TICKET_LIMIT) {
      const oldestId = this.#tickets.keys().next().value;
      if (oldestId === undefined) break;
      const oldest = this.#tickets.get(oldestId);
      this.#tickets.delete(oldestId);
      if (oldest) { try { this.#drop(oldest.event, "expired"); } catch { /* ignore */ } }
    }
    const ticketId = randomUUID();
    this.#tickets.set(ticketId, {
      event,
      policy: clonePolicy(policy),
      expiresAt: this.#now() + Math.max(10, Math.min(600, Math.floor(Number(this.settings.media.ticketTtlSec) || 120))) * 1000,
      ...(activeInterject ? { activeInterject: true } : {}),
    });
    return ticketId;
  }

  #collectResult(event: NormalizedEvent, policy: ChannelPolicy, activeInterject: boolean): HubIngestResult {
    const ticket = this.#reserveTicket(event, policy, activeInterject);
    return {
      action: "collect",
      channel: event.channel,
      account: event.account,
      ticket,
      limits: mediaLimits(this.settings.media),
    };
  }

  async ingest(raw: HubInboundEvent): Promise<HubIngestResult> {
    const event = normalizeEvent(raw, CHANNEL_IDS);
    if (!event) {
      const source = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const channel = typeof source.channel === "string" && CHANNEL_IDS.includes(source.channel as ChannelId)
        ? source.channel as ChannelId
        : "qq";
      const account = typeof source.account === "string" ? source.account.slice(0, 80) : "";
      return this.#drop({ channel, account }, "invalid");
    }

    const now = this.#now();
    const dedupeKey = event.channel + "\0" + event.account + "\0" + event.messageId;
    const seenAt = this.#seen.get(dedupeKey);
    if (seenAt !== undefined && seenAt + SEEN_TTL_MS > now) {
      return this.#drop(event, "duplicate", { duplicate: true });
    }
    if (seenAt !== undefined) this.#seen.delete(dedupeKey);
    this.#seen.set(dedupeKey, now);
    if (this.#seen.size > SEEN_LIMIT) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }

    this.#stats.total += 1;
    this.#noteAccount(event.channel, event.account);
    const policy = this.#policyFor(event.channel, event.account);
    const decision = decide(event, policy);
    if (decision.action === "drop") return this.#drop(event, decision.reason);
    // 暂时禁言：禁言期间该群消息默认「不触发」——不走限频、不进入主动插话 Router、不签发 collect 票据、
    // 不下载附件、不调用模型；但和普通未触发群消息一样，正文仍正常记入群历史缓存条目，供之后管理员 @ 或到期恢复时作上下文。
    // 唯一例外：管理员明确 @ 机器人的消息无视禁言，继续走正常派发流程（管理员 @ 其他群友/普通消息仍按普通消息不触发）。
    if (event.kind === "group" && this.#muteFor(event) && !this.#bypassesMute(event, policy)) {
      if (decision.text) this.#remember(event, decision.text);
      return this.#observedDrop(event, "group_muted");
    }
    // 软黑名单：同一渠道+机器人账号下，一个非管理员账号在任意群聊 60 秒内明确 @ 机器人次数严格超过阈值
    // （默认 3，即第 4 条）时，加入软黑名单一段时间（默认 20 分钟）。期间降低触发频率：未 @ 消息不触发主动插话；
    // @ 消息每隔冷却秒数（默认 60 秒）最多触发一次，其余不触发但正常记入群历史缓存；期间该账号触发的回复不引用原消息。
    if (event.kind === "group" && !policy.admins.includes(event.senderId)) {
      this.#pruneSoftBlacklist();
      let soft = this.#softEntryFor(event);
      if (!soft && event.atMentioned) soft = this.#trackMention(event, policy);
      if (soft) {
        const cooldownMs = Math.max(0, Math.floor(Number(policy.softBlacklistCooldownSec) || 0)) * 1000;
        const now = this.#now();
        const allowed = event.atMentioned && decision.action === "dispatch" && now - soft.lastTriggerAt >= cooldownMs;
        if (!allowed) {
          if (decision.text) this.#remember(event, decision.text);
          return this.#observedDrop(event, "soft_blacklisted");
        }
        soft.lastTriggerAt = now;
      }
    }
    if (decision.action === "observe") {
      // L2 Router：未 @ 的群消息先经触发/冷却/概率仲裁；未命中默认保持静默并只记入群历史。
      const routed = this.#router.evaluate(event, policy, decision.text);
      if (routed.action === "mute") {
        this.#remember(event, decision.text);
        return this.#drop(event, "not_mentioned", { observed: true });
      }
      if (this.#rateLimited(event, policy, decision.isAdmin)) {
        this.#remember(event, decision.text);
        return this.#drop(event, "rate_limited");
      }
      this.#router.commit(event);
      if (event.hasMedia) return this.#collectResult(event, policy, true);
      return this.#dispatchEvent(event, policy, decision.text, [], { activeInterject: true });
    }

    if (this.#rateLimited(event, policy, decision.isAdmin)) {
      return this.#drop(event, "rate_limited");
    }

    // 带媒体的消息：先由父插件放行并签发一次性票据；子插件物化附件后 submit，由父插件统一处理媒体。
    if (event.hasMedia) return this.#collectResult(event, policy, false);

    return this.#dispatchEvent(event, policy, decision.text, []);
  }

  #dispatchEvent(
    event: NormalizedEvent,
    policy: ChannelPolicy,
    processedText: string,
    images: HubImage[],
    options: { activeInterject?: boolean } = {},
  ): HubIngestResult {
    const peer = event.kind === "direct"
      ? "direct:" + event.conversationId
      : policy.groupSession === "member" ? "group:" + event.conversationId + ":" + event.senderId : "group:" + event.conversationId;
    const quotePrefix = formatQuoteBlock(event.quote);
    let text = quotePrefix ? quotePrefix + processedText : processedText;
    let historyApplied = false;
    if (event.kind === "group" && policy.historyCount > 0) {
      const recent = (this.#histories.get(this.#historyKey(event)) ?? []).slice(-policy.historyCount);
      if (recent.length) {
        text = formatHistory(recent) + "\n" + text;
        historyApplied = true;
      }
    }
    text = limitText(text, MAX_HOST_TEXT);
    if (event.kind === "group") this.#remember(event, processedText);

    // 默认引用策略：只有群聊里明确 @ 机器人触发、且当前渠道/账号策略勾选了「@ 时引用原消息」（quoteOnMention=true）时
    // 才固定引用原消息；群聊中因回复机器人/称呼机器人/未 @ 全量消息触发的回复、关闭 quoteOnMention 的 @ 触发，以及 L2 主动插话，
    // 默认都直发不引用。标记由 prepareOutbound 一次性消费并返回 quote=false，各子插件统一去掉 replyTo；
    // Agent 显式调用 channels_hub_quote_reply 的 quote=true 仍优先。
    const quoteByDefault = event.kind === "group" && event.atMentioned && policy.quoteOnMention && !options.activeInterject
      && this.#softEntryFor(event) === undefined;
    if (event.kind === "group" && !quoteByDefault) {
      this.#markNoQuote({ channel: event.channel, account: event.account, peer });
    }

    this.#stats.dispatched += 1;
    this.#record(event.channel, event.account, "dispatch", {
      ...(options.activeInterject ? { reason: "active_interject" } : {}),
      kind: event.kind,
      peer,
      sender: event.senderId,
      preview: safePreview(processedText || event.text, 60),
    });
    const senderProfile = event.senderName ? { nickname: event.senderName } : undefined;
    return {
      action: "dispatch",
      channel: event.channel,
      account: event.account,
      kind: event.kind,
      peer,
      messageId: event.messageId,
      historyApplied,
      ...(images.length ? { images } : {}),
      message: {
        peer,
        sender: event.senderId,
        ...(senderProfile ? { senderProfile } : {}),
        messageId: event.messageId,
        text,
      },
    };
  }

  async submit(input: HubSubmitInput): Promise<HubIngestResult> {
    const ticketId = typeof input?.ticket === "string" ? input.ticket : "";
    const ticket = ticketId ? this.#tickets.get(ticketId) : undefined;
    if (!ticket) {
      this.#stats.dropped += 1;
      this.#stats.byReason.expired = (this.#stats.byReason.expired ?? 0) + 1;
      return { action: "drop", channel: "qq", account: "", reason: "expired" };
    }
    this.#tickets.delete(ticketId);
    if (ticket.expiresAt <= this.#now()) {
      return this.#drop(ticket.event, "expired");
    }
    // 票据待提交期间群被暂时禁言：submit 时同样不触发——不处理附件、不派发模型，正文仍记入群历史缓存；
    // 管理员明确 @ 机器人触发的媒体票据仍无视禁言放行。
    if (ticket.event.kind === "group" && this.#muteFor(ticket.event)) {
      const policy = this.#policyFor(ticket.event.channel, ticket.event.account);
      if (!this.#bypassesMute(ticket.event, policy)) {
        const clean = limitText(cleanInboundText(ticket.event.text), policy.maxTextChars);
        if (clean) this.#remember(ticket.event, clean);
        return this.#observedDrop(ticket.event, "group_muted");
      }
    }
    const processed = await processAttachments(input.attachments, ticket.event.text, {
      settings: this.settings.media,
      transcribe: this.#media?.transcribe,
      readMedia: this.#media?.read,
      cacheMedia: this.#media?.cache,
      logger: this.#logger,
    });
    const media = this.#stats.media;
    const s = processed.stats;
    media.submitted += 1;
    media.attachments += s.attachments;
    media.images += s.images;
    media.audio += s.audio;
    media.transcribed += s.transcribed;
    media.asrFailed += s.asrFailed;
    media.asrSkipped += s.asrSkipped;
    media.videos += s.videos;
    media.files += s.files;
    media.textFiles += s.textFiles;
    media.dropped += s.dropped;
    media.cached += s.cached;
    if (!processed.text && processed.images.length === 0) {
      return this.#drop(ticket.event, "empty");
    }
    return this.#dispatchEvent(ticket.event, ticket.policy, processed.text, processed.images, {
      activeInterject: ticket.activeInterject === true,
    });
  }

  /**
   * 记录 Agent 对当前会话下一条回复的发送方式选择（仅在渠道策略 ttsMode="auto" 时生效）。
   * 同时按宿主 sessionId 与 渠道/账号/peer 建索引，便于适配器出站时无需依赖单一字段即可命中。
   */
  setReplyMode(input: { mode: "text" | "voice"; sessionId?: string; channel?: string; account?: string; peer?: string }): { mode: "text" | "voice" } {
    if (input?.mode !== "text" && input?.mode !== "voice") throw Error("回复方式只支持 text 或 voice");
    const keys: string[] = [];
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim().slice(0, 200) : "";
    const channel = typeof input.channel === "string" ? input.channel.trim().slice(0, 64) : "";
    const account = typeof input.account === "string" ? input.account.trim().slice(0, 200) : "";
    const peer = typeof input.peer === "string" ? input.peer.trim().slice(0, 300) : "";
    if (sessionId) keys.push("s:" + sessionId);
    if (channel && peer) keys.push("p:" + channel + "\0" + account + "\0" + peer);
    if (!keys.length) throw Error("缺少当前渠道会话信息，无法设置回复方式");
    this.#pruneReplyModes();
    // 同一键的旧选择（上一轮/未消费）直接替换并清理其所有键，避免旧条目残留。
    for (const [key, entry] of [...this.#replyModes]) {
      if (!keys.some((candidate) => entry.keys.includes(candidate))) continue;
      for (const entryKey of entry.keys) this.#replyModes.delete(entryKey);
      this.#replyModes.delete(key);
    }
    const entry = { mode: input.mode, at: this.#now(), keys };
    for (const key of keys) this.#replyModes.set(key, entry);
    return { mode: entry.mode };
  }

  #pruneReplyModes(): void {
    const now = this.#now();
    const ttlMs = 10 * 60 * 1000;
    for (const [key, entry] of [...this.#replyModes]) {
      if (now - entry.at <= ttlMs) continue;
      for (const entryKey of entry.keys) this.#replyModes.delete(entryKey);
      this.#replyModes.delete(key);
    }
    // 兜底：条目数异常增长时删除最旧的选择。
    if (this.#replyModes.size > 2000) {
      const entries = [...new Set(this.#replyModes.values())].sort((a, b) => a.at - b.at);
      for (const entry of entries.slice(0, entries.length - 1000)) {
        for (const entryKey of entry.keys) this.#replyModes.delete(entryKey);
      }
    }
  }

  #outboundKeys(input: { sessionId?: string; channel?: string; account?: string; peer?: string }): string[] {
    const keys: string[] = [];
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim().slice(0, 200) : "";
    const channel = typeof input.channel === "string" ? input.channel.trim().slice(0, 64) : "";
    const account = typeof input.account === "string" ? input.account.trim().slice(0, 200) : "";
    const peer = typeof input.peer === "string" ? input.peer.trim().slice(0, 300) : "";
    if (sessionId) keys.push("s:" + sessionId);
    if (channel && peer) keys.push("p:" + channel + "\0" + account + "\0" + peer);
    return keys;
  }

  /** 记录 Agent 显式要求引用/回复原消息（只影响当前这一条回复，发送后即消费，10 分钟未消费自动过期）。 */
  setReplyQuote(input: { sessionId?: string; channel?: string; account?: string; peer?: string }): { quote: true } {
    const keys = this.#outboundKeys(input);
    if (!keys.length) throw Error("缺少当前渠道会话信息，无法设置引用回复");
    this.#pruneReplyQuotes();
    for (const [key, entry] of [...this.#replyQuotes]) {
      if (!keys.some((candidate) => entry.keys.includes(candidate))) continue;
      for (const entryKey of entry.keys) this.#replyQuotes.delete(entryKey);
      this.#replyQuotes.delete(key);
    }
    const entry = { at: this.#now(), keys };
    for (const key of keys) this.#replyQuotes.set(key, entry);
    return { quote: true };
  }

  #pruneReplyQuotes(): void {
    const now = this.#now();
    const ttlMs = 10 * 60 * 1000;
    for (const [key, entry] of [...this.#replyQuotes]) {
      if (now - entry.at <= ttlMs) continue;
      for (const entryKey of entry.keys) this.#replyQuotes.delete(entryKey);
      this.#replyQuotes.delete(key);
    }
    if (this.#replyQuotes.size > 2000) {
      const entries = [...new Set(this.#replyQuotes.values())].sort((a, b) => a.at - b.at);
      for (const entry of entries.slice(0, entries.length - 1000)) {
        for (const entryKey of entry.keys) this.#replyQuotes.delete(entryKey);
      }
    }
  }

  #consumeReplyQuote(input: Pick<HubOutboundInput, "sessionId" | "channel" | "account" | "peer">): boolean {
    this.#pruneReplyQuotes();
    const candidates = this.#outboundKeys(input);
    const matched: Array<{ at: number; keys: string[] }> = [];
    for (const key of candidates) {
      const entry = this.#replyQuotes.get(key);
      if (entry && !matched.includes(entry)) matched.push(entry);
    }
    if (!matched.length) return false;
    for (const entry of matched) {
      for (const entryKey of entry.keys) this.#replyQuotes.delete(entryKey);
    }
    return true;
  }

  #markNoQuote(input: { channel: ChannelId; account: string; peer: string }): void {
    const now = this.#now();
    const ttlMs = 10 * 60 * 1000;
    for (const [key, at] of [...this.#suppressQuotes]) {
      if (now - at <= ttlMs) continue;
      this.#suppressQuotes.delete(key);
    }
    if (this.#suppressQuotes.size > 1000) {
      const oldest = [...this.#suppressQuotes.entries()].sort((a, b) => a[1] - b[1]);
      for (const [key] of oldest.slice(0, oldest.length - 500)) this.#suppressQuotes.delete(key);
    }
    for (const key of this.#outboundKeys(input)) this.#suppressQuotes.set(key, now);
  }

  #consumeNoQuote(input: Pick<HubOutboundInput, "sessionId" | "channel" | "account" | "peer">): boolean {
    const now = this.#now();
    const ttlMs = 10 * 60 * 1000;
    const candidates = this.#outboundKeys(input);
    let matched = false;
    for (const key of candidates) {
      const at = this.#suppressQuotes.get(key);
      if (at === undefined) continue;
      this.#suppressQuotes.delete(key);
      if (now - at <= ttlMs) matched = true;
    }
    return matched;
  }

  #consumeReplyMode(input: Pick<HubOutboundInput, "sessionId" | "channel" | "account" | "peer">): "text" | "voice" | null {
    this.#pruneReplyModes();
    const candidates = this.#outboundKeys(input);
    const matched: Array<{ mode: "text" | "voice"; at: number; keys: string[] }> = [];
    for (const key of candidates) {
      const entry = this.#replyModes.get(key);
      if (entry && !matched.includes(entry)) matched.push(entry);
    }
    if (!matched.length) return null;
    for (const entry of matched) {
      for (const entryKey of entry.keys) this.#replyModes.delete(entryKey);
    }
    matched.sort((a, b) => b.at - a.at);
    return matched[0].mode;
  }

  /**
   * Agent 通过 channels_hub_send_image 工具把图片加入当前会话的下一条出站回复。
   * 同一轮多次调用会累积；受单张 ≤4 MiB、最多 16 张、合计 ≤16 MiB 限制，发送后即消费。
   */
  queueOutboundImage(input: {
    image: HubOutboundImage;
    bytes?: number;
    sessionId?: string; channel?: string; account?: string; peer?: string;
  }): { count: number; bytes: number } {
    const image = input?.image;
    if (!image || typeof image.base64 !== "string" || !image.base64) throw Error("图片内容为空");
    const base64 = image.base64;
    if (!["image/png", "image/jpeg", "image/webp"].includes(image.mime)) throw Error("图片仅支持 PNG / JPEG / WebP");
    const bytes = Number.isFinite(Number(input.bytes)) && Number(input.bytes) > 0
      ? Math.floor(Number(input.bytes))
      : Buffer.from(base64, "base64").length;
    if (bytes <= 0 || bytes > IMAGE_LIMIT_BYTES) throw Error("单张图片不能超过 4 MiB");
    const keys = this.#outboundKeys(input);
    if (!keys.length) throw Error("缺少当前渠道会话信息，无法排队发送图片");
    this.#pruneOutboundImages();
    let entry = keys.map((key) => this.#outboundImages.get(key)).find(Boolean);
    if (!entry) {
      entry = { images: [], bytes: 0, at: this.#now(), keys };
    } else {
      // 已有条目：把本次键并入，保证后续按任意键都能命中同一组图片。
      for (const key of keys) if (!entry.keys.includes(key)) entry.keys.push(key);
    }
    if (entry.images.length >= IMAGE_LIMIT_COUNT) throw Error("单条回复最多发送 " + IMAGE_LIMIT_COUNT + " 张图片");
    if (entry.bytes + bytes > IMAGE_TOTAL_LIMIT_BYTES) throw Error("单条回复图片合计不能超过 16 MiB");
    entry.images.push({ mime: image.mime, base64, ...(image.filename ? { filename: image.filename } : {}) });
    entry.bytes += bytes;
    entry.at = this.#now();
    for (const key of entry.keys) this.#outboundImages.set(key, entry);
    return { count: entry.images.length, bytes: entry.bytes };
  }

  #pruneOutboundImages(): void {
    const now = this.#now();
    const ttlMs = 10 * 60 * 1000;
    for (const [key, entry] of [...this.#outboundImages]) {
      if (now - entry.at <= ttlMs) continue;
      for (const entryKey of entry.keys) this.#outboundImages.delete(entryKey);
      this.#outboundImages.delete(key);
    }
    if (this.#outboundImages.size > 2000) {
      const entries = [...new Set(this.#outboundImages.values())].sort((a, b) => a.at - b.at);
      for (const entry of entries.slice(0, entries.length - 1000)) {
        for (const entryKey of entry.keys) this.#outboundImages.delete(entryKey);
      }
    }
  }

  #consumeOutboundImages(input: Pick<HubOutboundInput, "sessionId" | "channel" | "account" | "peer">): HubOutboundImage[] {
    this.#pruneOutboundImages();
    const candidates = this.#outboundKeys(input);
    const matched: Array<{ images: HubOutboundImage[]; bytes: number; at: number; keys: string[] }> = [];
    for (const key of candidates) {
      const entry = this.#outboundImages.get(key);
      if (entry && !matched.includes(entry)) matched.push(entry);
    }
    if (!matched.length) return [];
    for (const entry of matched) {
      for (const entryKey of entry.keys) this.#outboundImages.delete(entryKey);
    }
    matched.sort((a, b) => a.at - b.at);
    const merged: HubOutboundImage[] = [];
    let bytes = 0;
    for (const entry of matched) {
      for (const image of entry.images) {
        if (merged.length >= IMAGE_LIMIT_COUNT) break;
        const size = Buffer.from(image.base64, "base64").length;
        if (bytes + size > IMAGE_TOTAL_LIMIT_BYTES) continue;
        merged.push(image);
        bytes += size;
      }
    }
    return merged;
  }

  #senderKey(channel: ChannelId, account: string, senderId: string): string {
    return channel + "\0" + account + "\0" + senderId;
  }

  #pruneSoftBlacklist(): void {
    const now = this.#now();
    for (const [key, entry] of this.#softBlacklist) {
      if (entry.until <= now) this.#softBlacklist.delete(key);
    }
    if (this.#softBlacklist.size > 5000) {
      const oldest = [...this.#softBlacklist.entries()].sort((a, b) => a[1].until - b[1].until);
      for (const [key] of oldest.slice(0, oldest.length - 2500)) this.#softBlacklist.delete(key);
    }
    for (const [key, list] of this.#mentionTimes) {
      const recent = list.filter((at) => now - at < SOFT_BLACKLIST_WINDOW_MS);
      if (recent.length) this.#mentionTimes.set(key, recent);
      else this.#mentionTimes.delete(key);
    }
    while (this.#mentionTimes.size > 5000) {
      const oldestKey = this.#mentionTimes.keys().next().value;
      if (oldestKey === undefined) break;
      this.#mentionTimes.delete(oldestKey);
    }
  }

  #softEntryFor(event: Pick<NormalizedEvent, "channel" | "account" | "senderId">): SoftBlacklistEntry | undefined {
    const key = this.#senderKey(event.channel, event.account, event.senderId);
    const entry = this.#softBlacklist.get(key);
    if (!entry) return undefined;
    if (entry.until <= this.#now()) {
      this.#softBlacklist.delete(key);
      return undefined;
    }
    return entry;
  }

  /** 记录一次群聊明确 @ 机器人；60 秒内次数严格超过策略阈值时加入软黑名单并返回新条目。 */
  #trackMention(event: NormalizedEvent, policy: ChannelPolicy): SoftBlacklistEntry | undefined {
    const limit = Math.max(0, Math.floor(Number(policy.softBlacklistMentionLimit) || 0));
    if (limit <= 0) return undefined;
    const key = this.#senderKey(event.channel, event.account, event.senderId);
    const now = this.#now();
    const recent = (this.#mentionTimes.get(key) ?? []).filter((at) => now - at < SOFT_BLACKLIST_WINDOW_MS);
    recent.push(now);
    if (recent.length > limit) {
      const minutes = Math.max(1, Math.min(1440, Math.floor(Number(policy.softBlacklistMinutes) || 20)));
      const entry: SoftBlacklistEntry = {
        channel: event.channel,
        account: event.account,
        senderId: event.senderId,
        startedAt: now,
        until: now + minutes * 60_000,
        lastTriggerAt: now,
      };
      this.#softBlacklist.set(key, entry);
      this.#mentionTimes.delete(key);
      if (this.#softBlacklist.size > 5000) {
        const oldest = [...this.#softBlacklist.entries()].sort((a, b) => a[1].until - b[1].until);
        for (const [oldKey] of oldest.slice(0, oldest.length - 2500)) this.#softBlacklist.delete(oldKey);
      }
      return entry;
    }
    this.#mentionTimes.set(key, recent);
    return undefined;
  }

  #softView(entry: SoftBlacklistEntry, now: number): HubSoftBlacklistView {
    return {
      channel: entry.channel,
      account: entry.account,
      senderId: entry.senderId,
      startedAt: new Date(entry.startedAt).toISOString(),
      until: new Date(entry.until).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((entry.until - now) / 1000)),
    };
  }

  #muteKey(channel: ChannelId, account: string, conversationId: string): string {
    return channel + "\0" + account + "\0" + conversationId;
  }

  #pruneMutes(): void {
    const now = this.#now();
    for (const [key, entry] of this.#mutes) {
      if (entry.until <= now) this.#mutes.delete(key);
    }
    if (this.#mutes.size > 5000) {
      const oldest = [...this.#mutes.entries()].sort((a, b) => a[1].until - b[1].until);
      for (const [key] of oldest.slice(0, oldest.length - 2500)) this.#mutes.delete(key);
    }
  }

  #muteFor(event: Pick<NormalizedEvent, "channel" | "account" | "conversationId">): MuteEntry | undefined {
    this.#pruneMutes();
    return this.#mutes.get(this.#muteKey(event.channel, event.account, event.conversationId));
  }

  /** 管理员明确 @ 机器人的消息无视群聊暂时禁言（回复/称呼机器人、普通群消息、非管理员仍被屏蔽）。 */
  #bypassesMute(event: Pick<NormalizedEvent, "kind" | "atMentioned" | "senderId">, policy: ChannelPolicy): boolean {
    return event.kind === "group" && event.atMentioned === true && policy.admins.includes(event.senderId);
  }

  #muteView(entry: MuteEntry, now: number): HubMuteView {
    return {
      channel: entry.channel,
      account: entry.account,
      conversationId: entry.conversationId,
      minutes: entry.minutes,
      startedAt: new Date(entry.startedAt).toISOString(),
      until: new Date(entry.until).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((entry.until - now) / 1000)),
    };
  }

  /**
   * 暂时禁言指定群聊/频道：按 渠道 + 账号 + 群会话 维度屏蔽一段时间（到期自动恢复）。
   * 只允许该渠道/账号策略 admins 列表里的管理员调用；默认时长取策略的 muteDefaultMinutes（默认 15 分钟），
   * 也可通过 minutes 显式指定 1–1440 分钟。禁言期间消息不触发但仍记入群历史缓存；管理员明确 @ 机器人的消息无视禁言放行。
   */
  muteGroup(input: { channel: ChannelId; account?: string; peer?: string; minutes?: number; by?: string }): HubMuteView {
    if (!input || !CHANNEL_IDS.includes(input.channel)) throw Error("未知渠道");
    const target = parsePeer(typeof input.peer === "string" ? input.peer : "");
    if (!target || target.kind !== "group") throw Error("暂时禁言只支持群聊/频道会话");
    const account = typeof input.account === "string" ? input.account.trim().slice(0, 200) : "";
    if (/[\u0000-\u001f\u007f]/.test(account)) throw Error("账号无效");
    const policy = this.#policyFor(input.channel, account || undefined);
    const by = typeof input.by === "string" ? input.by.trim().slice(0, 200) : "";
    if (!by || !policy.admins.includes(by)) throw Error("只有管理员可以暂时禁言本群");
    let minutes = policy.muteDefaultMinutes;
    if (input.minutes !== undefined) {
      const value = Number(input.minutes);
      if (!Number.isInteger(value) || value < 1 || value > 1440) throw Error("禁言时长必须是 1–1440 的整数（分钟）");
      minutes = value;
    }
    this.#pruneMutes();
    const now = this.#now();
    const entry: MuteEntry = {
      channel: input.channel,
      account,
      conversationId: target.conversationId,
      minutes,
      startedAt: now,
      until: now + minutes * 60_000,
    };
    this.#mutes.set(this.#muteKey(entry.channel, entry.account, entry.conversationId), entry);
    return this.#muteView(entry, now);
  }

  async prepareOutbound(input: HubOutboundInput): Promise<HubOutboundPlan> {
    const text = stripSourceLabels(typeof input?.text === "string" ? input.text : "");
    if (!CHANNEL_IDS.includes(input?.channel)) return { text };
    const policy = this.#policyFor(input.channel, input.account);
    // Agent 自主选择：默认文字；Agent 本轮调用 channels_hub_reply_mode 选择 voice 时才合成语音（失败回退文字）。
    const replyMode = this.#consumeReplyMode({ sessionId: input.sessionId, channel: input.channel, account: input.account, peer: input.peer });
    const quoteRequested = this.#consumeReplyQuote({ sessionId: input.sessionId, channel: input.channel, account: input.account, peer: input.peer });
    const noQuoteRequested = this.#consumeNoQuote({ sessionId: input.sessionId, channel: input.channel, account: input.account, peer: input.peer });
    const queuedImages = this.#consumeOutboundImages({ sessionId: input.sessionId, channel: input.channel, account: input.account, peer: input.peer });
    // quote=true：Agent 显式要求引用；quote=false：群聊非 @ 触发/关闭 quoteOnMention 的 @ 触发/主动插话默认直发（Agent 显式 quote 优先）。
    const quotePlan = quoteRequested ? { quote: true as const } : noQuoteRequested ? { quote: false as const } : {};
    const effectiveTtsMode = policy.ttsMode === "auto" ? (replyMode === "voice" ? "voice_only" : "off") : policy.ttsMode;
    if (!text.trim()) return { text, ...(queuedImages.length ? { images: queuedImages } : {}), ...quotePlan };
    let imageError = "";
    // 长回复转图片：严格超过阈值（按 Unicode 字符数）时转成 PNG；成功则跳过 TTS，避免同时发长语音/长文本刷屏。
    // Agent 主动排队的图片与长回复分页合并（分页优先保留，合计不超过 16 张）。
    if (policy.longReplyToImage) {
      const length = Array.from(text).length;
      if (length > policy.longReplyToImageThreshold) {
        try {
          const pages = (this.#renderImage ?? renderTextImages)(text);
          const images: HubOutboundImage[] = pages.map((buffer, index) => ({
            mime: "image/png",
            base64: buffer.toString("base64"),
            filename: "reply" + (pages.length > 1 ? "-" + String(index + 1) : "") + ".png",
          }));
          if (images.length) {
            this.#stats.image.converted += 1;
            this.#stats.image.pages += images.length;
            return {
              text: policy.longReplyToImageKeepText ? text : "",
              images: [...images, ...queuedImages].slice(0, IMAGE_LIMIT_COUNT),
              imageApplied: true,
              ...quotePlan,
            };
          }
        } catch (error: any) {
          this.#stats.image.failed += 1;
          imageError = String(error?.message ?? error).slice(0, 200);
          this.#logger?.warn("长回复转图片失败，回退为普通文本/TTS 流程", { channel: input.channel, error: imageError });
        }
      }
    }
    const failedPlan = (plan: HubOutboundPlan): HubOutboundPlan => ({
      ...plan,
      ...(imageError ? { imageError } : {}),
      ...(queuedImages.length ? { images: queuedImages } : {}),
      ...quotePlan,
    });
    if (effectiveTtsMode === "off") return failedPlan({ text });
    this.#stats.tts.requested += 1;
    const synthesize = this.#media?.synthesize;
    if (!synthesize) {
      this.#stats.tts.noService += 1;
      return failedPlan({ text, ttsError: "未安装可用的 TTS 服务（omni 听说读写）" });
    }
    try {
      const audio = await synthesize({ text });
      if (!audio) {
        this.#stats.tts.noService += 1;
        return failedPlan({ text, ttsError: "未安装可用的 TTS 服务（omni 听说读写）" });
      }
      if (typeof audio.base64 !== "string" || !audio.base64) {
        this.#stats.tts.failed += 1;
        return failedPlan({ text, ttsError: "TTS 服务未返回音频" });
      }
      const mime = typeof audio.mime === "string" && audio.mime.trim() ? audio.mime.trim().slice(0, 80) : "audio/wav";
      const keepText = effectiveTtsMode === "voice_and_text";
      this.#stats.tts.synthesized += 1;
      return failedPlan({ text: keepText ? text : "", voice: { mime, base64: audio.base64 }, ttsApplied: true });
    } catch (error: any) {
      this.#stats.tts.failed += 1;
      const message = String(error?.message ?? error).slice(0, 200);
      this.#logger?.warn("父插件 TTS 合成失败，回退为文本回复", { channel: input.channel, error: message });
      return failedPlan({ text, ttsError: message });
    }
  }

  async reportAdapter(raw: HubAdapterReport): Promise<void> {
    if (!raw || typeof raw !== "object" || !CHANNEL_IDS.includes(raw.channel)) throw Error("未知渠道");
    const account = cleanIdentifier(raw.account, 200);
    if (!account) throw Error("渠道账号无效");
    const adapterId = typeof raw.adapterId === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(raw.adapterId)
      ? raw.adapterId
      : adapterIdFor(raw.channel);
    const key = adapterId + "\0" + account;
    this.#noteAccount(raw.channel, account);
    const state = typeof raw.state === "string" ? raw.state.slice(0, 40) : "unknown";
    const detail = typeof raw.detail === "string" ? raw.detail.slice(0, 300) : "";
    const identity = typeof raw.identity === "string" ? raw.identity.slice(0, 200) : "";
    const name = typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : CHANNEL_LABELS[raw.channel];
    const previous = this.#adapters.get(key);
    if (state === "reconnecting" && previous?.state !== "reconnecting") {
      const reconnectKey = raw.channel + ":" + account;
      this.#stats.reconnects[reconnectKey] = (this.#stats.reconnects[reconnectKey] ?? 0) + 1;
    }
    this.#adapters.set(key, {
      channel: raw.channel,
      adapterId,
      account,
      name,
      state,
      detail,
      identity,
      updatedAt: new Date(this.#now()).toISOString(),
    });
  }

  async removeAdapter(input: { channel: ChannelId; account: string }): Promise<void> {
    if (!input || !CHANNEL_IDS.includes(input.channel)) throw Error("未知渠道");
    const account = sanitizeAccountId(input.account);
    if (!account) return;
    this.#adapters.delete(adapterIdFor(input.channel) + "\0" + account);
    this.#knownAccounts.get(input.channel)?.delete(account);
  }

  /**
   * 平台撤回/删除事件：清理同渠道账号下该消息的待提交媒体票据（计为 drop/recalled）
   * 并从群历史环移除对应条目；已派发给宿主的消息无法撤回。
   */
  async revoke(input: HubRevokeInput): Promise<HubRevokeResult> {
    if (!input || typeof input !== "object" || !CHANNEL_IDS.includes(input.channel)) throw Error("未知渠道");
    const account = sanitizeAccountId(input.account);
    const messageId = typeof input.messageId === "string" ? input.messageId.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) : "";
    if (!account || !messageId) return { clearedTickets: 0, removedHistory: 0 };
    const conversationId = typeof input.conversationId === "string" && input.conversationId.trim()
      ? cleanIdentifier(input.conversationId, 200) ?? ""
      : "";
    let clearedTickets = 0;
    for (const [ticketId, ticket] of [...this.#tickets.entries()]) {
      if (ticket.event.channel !== input.channel || ticket.event.account !== account || ticket.event.messageId !== messageId) continue;
      if (conversationId && ticket.event.conversationId !== conversationId) continue;
      this.#tickets.delete(ticketId);
      this.#stats.media.recalled += 1;
      clearedTickets += 1;
      this.#drop(ticket.event, "recalled");
    }
    let removedHistory = 0;
    for (const [key, list] of this.#histories.entries()) {
      if (conversationId && !key.endsWith("\0group:" + conversationId)) continue;
      const kept = list.filter((entry) => {
        if (entry.messageId !== messageId) return true;
        removedHistory += 1;
        return false;
      });
      if (kept.length !== list.length) this.#histories.set(key, kept);
    }
    if (removedHistory > 0 && clearedTickets === 0) {
      this.#record(input.channel, account, "recall", {
        reason: "recalled",
        ...(conversationId ? { kind: "group" as const, peer: "group:" + conversationId } : {}),
        preview: "撤回清理 " + removedHistory + " 条群历史",
      });
    }
    return { clearedTickets, removedHistory };
  }

  #status(): HubStatus {
    const policies = {} as Record<ChannelId, ChannelPolicy>;
    const accountPolicies: Partial<Record<ChannelId, Record<string, ChannelPolicy>>> = {};
    const knownAccounts = {} as Record<ChannelId, string[]>;
    for (const channel of CHANNEL_IDS) {
      policies[channel] = clonePolicy(this.settings.channels[channel]);
      const overrides = this.settings.accounts[channel];
      if (overrides && Object.keys(overrides).length) {
        const copy: Record<string, ChannelPolicy> = {};
        for (const [account, policy] of Object.entries(overrides)) copy[account] = clonePolicy(policy);
        accountPolicies[channel] = copy;
      }
      const known = new Set<string>();
      for (const account of this.#knownAccounts.get(channel) ?? []) known.add(account);
      for (const account of Object.keys(overrides ?? {})) known.add(account);
      for (const adapter of this.#adapters.values()) if (adapter.channel === channel) known.add(adapter.account);
      knownAccounts[channel] = [...known].sort();
    }
    const adapters = [...this.#adapters.values()]
      .sort((a, b) => CHANNEL_IDS.indexOf(a.channel) - CHANNEL_IDS.indexOf(b.channel) || a.adapterId.localeCompare(b.adapterId) || a.account.localeCompare(b.account))
      .map((item) => ({ ...item }));
    this.#pruneMutes();
    this.#pruneSoftBlacklist();
    const now = this.#now();
    const mutes = [...this.#mutes.values()]
      .map((entry) => this.#muteView(entry, now))
      .sort((a, b) => a.channel.localeCompare(b.channel) || a.account.localeCompare(b.account) || a.conversationId.localeCompare(b.conversationId));
    const softBlacklist = [...this.#softBlacklist.values()]
      .map((entry) => this.#softView(entry, now))
      .sort((a, b) => a.channel.localeCompare(b.channel) || a.account.localeCompare(b.account) || a.senderId.localeCompare(b.senderId));
    return {
      policies,
      accountPolicies,
      knownAccounts,
      media: { ...this.settings.media },
      adapters,
      stats: {
        total: this.#stats.total,
        dispatched: this.#stats.dispatched,
        dropped: this.#stats.dropped,
        byReason: { ...this.#stats.byReason },
        media: { ...this.#stats.media },
        tts: { ...this.#stats.tts },
        image: { ...this.#stats.image },
        reconnects: { ...this.#stats.reconnects },
        router: this.#router.stats(),
      },
      recent: this.#recent.map((item) => ({ ...item })),
      mutes,
      softBlacklist,
    };
  }

  async status(): Promise<HubStatus> {
    return this.#status();
  }
}
