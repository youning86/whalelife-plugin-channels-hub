/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 父插件与子插件共享的纯数据契约。
 *
 * 这里只放可跨插件 RPC 传递的普通对象（字符串、数字、布尔、数组、Uint8Array），
 * 不放回调或平台客户端实例。子插件调用父插件的 `channels-hub` 服务时：
 *   1. `policy(channel)` 读取当前权限/过滤策略；
 *   2. `ingest(event)` 由父插件统一判定是否放行，并生成带 peer 的入站消息；
 *   3. 子插件自己调用宿主 `ctx.channels` 的 handle.receive / adapter.send；
 *   4. `reportAdapter(report)` 只上报连接状态，供父插件总览页展示。
 *
 * 过滤、白名单、群聊 @ 规则、限频、群历史上下文和 permission 档位全在父插件；
 * 子插件只做平台协议收发与消息归一化。
 */

export type ChannelId = "qq" | "qqofficial" | "kook" | "feishu" | "telegram" | "discord";
export const CHANNEL_IDS: readonly ChannelId[] = ["qq", "qqofficial", "kook", "feishu", "telegram", "discord"] as const;
export const CHANNEL_LABELS: Record<ChannelId, string> = {
  qq: "QQ（OneBot 11）",
  qqofficial: "QQ 官方机器人",
  kook: "KOOK",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
};

export const HUB_SERVICE = "channels-hub";
export const HUB_EVENT_POLICY_CHANGED = "plugin:channels-hub:policy-changed";

/** 宿主渠道 ID 加 hub- 前缀，避免与独立的 snowluma / qq / qqbot 插件冲突。 */
export function adapterIdFor(channel: ChannelId): string {
  return "hub-" + channel;
}

export type Permission = "off" | "ask" | "full";
export type GroupSession = "member" | "group";
export type TtsMode = "off" | "voice_only" | "voice_and_text" | "auto";

export type HubMediaSettings = {
  /** 收到音频附件时调用 ASR（需要语音插件提供 transcribe 服务）。 */
  transcribeAudio: boolean;
  /** 文本类文件（txt/md/json 等）是否缓存原始文件并把缓存路径交给模型按需读取；关闭后只留文件名占位。 */
  readTextFiles: boolean;
  /** 下载文件的最大字节数；更大的文件只传元数据，由父插件生成占位。 */
  maxFileBytes: number;
  /** 旧版文本内联读取字符上限（保留配置兼容；文本类文件现在只给缓存路径，不再展开正文）。 */
  textFileMaxChars: number;
  /** 单条消息最多物化多少个附件（1–32）。 */
  maxAttachments: number;
  /** 媒体两阶段收集的票据有效期（秒，10–600）；超时后 submit 按 expired 丢弃。 */
  ticketTtlSec: number;
  /** 视频下载/处理上限（字节，64 KiB–64 MiB）；超过时子插件只传元数据，不下载视频字节。 */
  maxVideoBytes: number;
  /** 未处理媒体缓存（data/media/）保留天数（1–365，默认 7）；超过后自动清理。 */
  cacheRetentionDays: number;
  /** 单个缓存文件大小上限（字节，64 KiB–64 MiB，默认 16 MiB）；超过上限的媒体直接不保存到缓存。 */
  cacheMaxFileBytes: number;
};

export type ChannelPolicy = {
  /** 父插件层面的总开关；关闭后 ingest 一律拒绝并返回 channel_disabled。 */
  enabled: boolean;
  direct: boolean;
  group: boolean;
  /** 群聊只有被 @ 机器人的消息才派发给模型；未 @ 的消息只进父插件的群历史环。 */
  groupRequireMention: boolean;
  /** 群聊明确 @ 机器人触发的回复是否默认引用（@）原消息；false 时默认直发不引用，仅 Agent 显式请求引用才引用。 */
  quoteOnMention: boolean;
  /** 群聊会话归属：每位成员独立会话，还是整群共用一个会话。 */
  groupSession: GroupSession;
  /**
   * 跟随宿主当前会话（与 Web 共用当前选择）：开启后，每条新入站消息派发前都会把该 peer 的渠道路由绑定或重绑到宿主当前会话；
   * Web 切换会话只影响下一条新消息，已开始的回复留在原会话。默认关闭，保持每个 peer 独立的渠道会话。
   */
  followCurrentSession: boolean;
  /** 直接回传给宿主渠道适配器的权限档位。 */
  permission: Permission;
  /** 消息路由到的人格：'active' 跟随宿主当前人格；其它值必须是宿主中存在的人格 ID。 */
  persona: string;
  /** 父插件出站 TTS：auto 由 Agent 逐条自主选择文字或语音（默认文字，语音合成失败回退文本）；off 只用文本；voice_only 只发语音（合成失败回退文本）；voice_and_text 语音与文本都发。 */
  ttsMode: TtsMode;
  /** 长回复转图片：Agent 回复超过 longReplyToImageThreshold 个字符时渲染成图片发送，主要用于防刷屏。 */
  longReplyToImage: boolean;
  /** 长回复转图片的字符阈值（50–5000）；按 Unicode 字符数计，严格超过才触发。 */
  longReplyToImageThreshold: number;
  /** 转成图片后是否同时发送文字版：false 只发图片，true 图片与文字都发。 */
  longReplyToImageKeepText: boolean;
  allowUsers: string[];
  allowGroups: string[];
  denyUsers: string[];
  denyGroups: string[];
  /** 管理员：无视白名单、黑名单与限频。 */
  admins: string[];
  /** 命中任意关键词（忽略大小写）的消息丢弃，不进历史、不进模型。 */
  blockedKeywords: string[];
  /** 文本以任意前缀开头时忽略（例如 #、!）。 */
  ignoredPrefixes: string[];
  /** 群聊被 @ 时向上回溯多少条历史消息（文字与媒体占位都算，0 表示不带）。 */
  historyCount: number;
  /** 单条正文最大字符数；超过会截断并加提示。 */
  maxTextChars: number;
  /** 每个发送者在一个窗口内最多触发多少轮；0 表示不限频。 */
  rateLimitWindowSec: number;
  rateLimitMax: number;
  /** 暂时禁言默认时长（分钟，1–1440，默认 15）：管理员在群里 @ 机器人要求闭嘴时，channels_hub_mute 未显式指定 minutes 则用该值。 */
  muteDefaultMinutes: number;
  /** 软黑名单：同一机器人账号下，一个非管理员账号在任意群聊 60 秒内明确 @ 机器人次数严格超过该值时自动加入软黑名单；0 关闭（默认 3，即第 4 条触发）。 */
  softBlacklistMentionLimit: number;
  /** 软黑名单持续时长（分钟，1–1440，默认 20），到期自动解除。 */
  softBlacklistMinutes: number;
  /** 软黑名单期间同一账号 @ 触发的最小间隔秒数（5–3600，默认 60）：未到间隔的消息不触发但正常进群历史缓存；期间该账号触发的回复不引用原消息。 */
  softBlacklistCooldownSec: number;
  /** 消息渠道 L2 Router：群聊未 @ 消息的主动插话（默认关闭，按渠道/账号策略启用）。 */
  activeInterjectEnabled: boolean;
  /** 通过消息条数/冷却闸门后，主动插话的触发概率（1–100%）。 */
  activeInterjectChance: number;
  /** 两次主动插话之间，至少需要先观察到多少条未 @ 群消息（0–100）。 */
  activeInterjectMinMessages: number;
  /** 同一群两次主动插话的最小间隔秒数（0 表示不限制）。 */
  activeInterjectCooldownSec: number;
  /** 同一发送者在同一渠道账号下触发主动插话后的最小间隔秒数（0 表示不限制）。 */
  activeInterjectUserCooldownSec: number;
};

export type HubRouterStats = {
  /** 经过 Router 评估的未 @ 群消息数。 */
  candidates: number;
  /** 最终触发主动插话并派发的条数。 */
  triggered: number;
  /** 被 Router 保持静默的条数。 */
  muted: number;
  /** 静默原因计数：disabled / empty / min_messages / cooldown / user_cooldown / chance。 */
  mutedBy: Record<string, number>;
};

export type HubImage = {
  type: "image";
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: Uint8Array;
  detail?: "auto" | "low" | "high";
};

/** 子插件交给父插件处理的统一附件类型：子插件不区分业务语义，只按平台原始类型打标。 */
export type HubAttachmentKind = "text" | "image" | "audio" | "video" | "file";

export type HubAttachment = {
  kind: HubAttachmentKind;
  /** 图片/音频等原始 MIME；父插件仍会按魔数或文本内容校验。 */
  mime?: string;
  filename?: string;
  /** 平台声明的字节大小；下载失败时可只带元数据，由父插件生成占位。 */
  size?: number;
  /** 纯文本附件内容（可选）。 */
  text?: string;
  /** 图片/音频/文件字节；视频与超限文件可以省略，由父插件生成占位。 */
  data?: Uint8Array;
};

export type HubMediaLimits = {
  image: number;
  audio: number;
  file: number;
  video: number;
  maxAttachments: number;
};

/** 父插件出站图片（长回复转图片）：PNG base64。 */
export type HubOutboundImage = {
  mime: string;
  base64: string;
  filename?: string;
};

/** 父插件出站处理结果：子插件只负责把 text / voice / images 按平台能力发出去。 */
export type HubOutboundPlan = {
  text: string;
  voice?: { mime: string; base64: string };
  /** 长回复转图片生成的多页 PNG；存在时子插件应按平台能力发送图片。 */
  images?: HubOutboundImage[];
  ttsApplied?: boolean;
  ttsError?: string;
  /** 是否已把长回复转为图片（true 时通常不再走 TTS）。 */
  imageApplied?: boolean;
  /** 转图片失败时的原因（已回退为普通文本/TTS 流程）。 */
  imageError?: string;
  /**
   * 引用回复控制：true = Agent 显式要求引用原消息（任何触发方式都保留 replyTo）；
   * false = 明确不引用（群聊非 @ 触发与主动插话默认直发）；undefined = 默认（私聊不引用；群聊仅 @ 触发保留原引用）。
   */
  quote?: boolean;
};

export type HubOutboundInput = {
  channel: ChannelId;
  account: string;
  peer: string;
  text: string;
  /** 宿主会话 ID（可选）；用于匹配 Agent 通过 tools 设置的逐条回复方式。 */
  sessionId?: string;
};

export type SenderProfile = { nickname?: string; remark?: string };

/** 入站消息的引用/回复摘要（纯数据，向后兼容的可选字段）。 */
export type HubQuote = {
  messageId?: string;
  senderId?: string;
  senderName?: string;
  /** 被引用消息的正文；父插件清洗后以「引用内容（背景资料）」前缀注入。 */
  text?: string;
  /** 被引用消息带附件但正文为空时置 true，父插件显示 `[附件]`。 */
  hasMedia?: boolean;
};

/** 子插件归一化后的入站事件（纯数据）。媒体由子插件在父插件放行后再下载。 */
export type HubInboundEvent = {
  channel: ChannelId;
  account: string;
  kind: "direct" | "group";
  /** 单聊：对话方 ID（QQ 号 / Telegram chat id / Discord DM channel id / 飞书 chat_id）；群聊：群或频道 ID。 */
  conversationId: string;
  senderId: string;
  senderName?: string;
  messageId: string;
  text: string;
  /** 群聊里这条消息是否明确 @ 了机器人、回复/引用了机器人消息，或开头称呼机器人名称；单聊忽略。 */
  mentioned?: boolean;
  /**
   * 群聊里这条消息是否因明确 @ 机器人而触发（平台 @ 实体/标记/手打 @机器人名）；
   * 不同于回复机器人消息或开头称呼触发。父插件只对群聊 @ 触发的消息默认固定引用原消息；
   * 缺省且 mentioned=true 时按 @ 触发兼容处理。
   */
  atMentioned?: boolean;
  fromSelf?: boolean;
  /** 平台消息带图片/文件等媒体但尚未下载，用于空消息判断与后续取图。 */
  hasMedia?: boolean;
  /** 可选的被引用/回复消息摘要（由父插件统一格式化，子插件不再自行拼前缀）。 */
  quote?: HubQuote;
  /** 可选的被回复消息 ID（平台原生回复 ID）。 */
  replyTo?: string;
  timestamp?: number;
};

export type HubGateMessage = {
  peer: string;
  sender: string;
  senderProfile?: SenderProfile;
  messageId: string;
  text: string;
};

export type HubDropReason =
  | "duplicate"
  | "invalid"
  | "expired"
  | "self"
  | "channel_disabled"
  | "direct_disabled"
  | "group_disabled"
  | "user_denied"
  | "group_denied"
  | "user_not_allowed"
  | "group_not_allowed"
  | "group_muted"
  | "soft_blacklisted"
  | "ignored_prefix"
  | "blocked_keyword"
  | "not_mentioned"
  | "empty"
  | "rate_limited"
  | "recalled";

export type HubIngestResult =
  | {
      action: "dispatch";
      channel: ChannelId;
      account: string;
      kind: "direct" | "group";
      peer: string;
      messageId: string;
      message: HubGateMessage;
      /** 父插件从子插件附件里校验/抽取出的图片，子插件直接交给宿主 receive。 */
      images?: HubImage[];
      historyApplied: boolean;
    }
  | {
      /** 父插件已放行但消息带媒体：子插件按 limits 物化附件后调用 submit(ticket)。 */
      action: "collect";
      channel: ChannelId;
      account: string;
      ticket: string;
      limits: HubMediaLimits;
    }
  | {
      action: "drop";
      channel: ChannelId;
      account: string;
      reason: HubDropReason;
      duplicate?: boolean;
      /** 群聊未 @ 或暂时禁言期间不触发的消息已进入群历史缓存，仅作上下文。 */
      observed?: boolean;
    };

export type HubSubmitInput = { ticket: string; attachments: HubAttachment[] };

export type HubAdapterReport = {
  channel: ChannelId;
  account: string;
  adapterId?: string;
  name?: string;
  state: string;
  detail?: string;
  identity?: string;
};

export type HubRecentEvent = {
  at: string;
  channel: ChannelId;
  account: string;
  action: "dispatch" | "drop" | "report" | "recall";
  reason?: string;
  kind?: "direct" | "group";
  peer?: string;
  sender?: string;
  preview?: string;
};

/** 媒体/ASR 处理统计（父插件在 submit 时累计）。 */
export type HubMediaStats = {
  /** 成功核销票据并处理附件的批次数。 */
  submitted: number;
  attachments: number;
  images: number;
  audio: number;
  transcribed: number;
  asrFailed: number;
  asrSkipped: number;
  videos: number;
  files: number;
  textFiles: number;
  dropped: number;
  /** 因平台撤回清理掉的待提交媒体票据数。 */
  recalled: number;
  /** 未处理媒体（音频/文件/视频/无效图片）落盘缓存为本地路径的次数。 */
  cached: number;
};

/** TTS 出站统计（父插件 prepareOutbound 时累计）。 */
export type HubTtsStats = {
  requested: number;
  synthesized: number;
  failed: number;
  /** 渠道开启 TTS 但宿主未安装可用 TTS 服务。 */
  noService: number;
};

/** 长回复转图片统计（父插件 prepareOutbound 时累计）。 */
export type HubImageOutboundStats = {
  /** 成功转成图片并返回给子插件的回复数。 */
  converted: number;
  /** 累计生成图片页数（长文本可能分多页）。 */
  pages: number;
  /** 渲染失败次数（失败时回退普通文本）。 */
  failed: number;
};

export type HubStats = {
  total: number;
  dispatched: number;
  dropped: number;
  /** 丢弃原因计数：duplicate / invalid / expired / self / 黑白名单 / 关键词 / 前缀 / not_mentioned / rate_limited / recalled 等。 */
  byReason: Record<string, number>;
  media: HubMediaStats;
  tts: HubTtsStats;
  image: HubImageOutboundStats;
  /** 各渠道账号进入 reconnecting 状态的次数；key 为 `<channel>:<account>`。 */
  reconnects: Record<string, number>;
  router: HubRouterStats;
};

export type HubRevokeInput = {
  channel: ChannelId;
  account: string;
  /** 平台撤回事件里的消息 ID（对应入站事件的 messageId）。 */
  messageId: string;
  /** 可选：限定会话/群 ID，避免极端情况下同 ID 误清其它会话。 */
  conversationId?: string;
};

export type HubRevokeResult = {
  /** 被撤回清理掉的待提交媒体票据数。 */
  clearedTickets: number;
  /** 从群历史环中移除的条目数。 */
  removedHistory: number;
};

/** 渠道级即时启停开关：写 channels[channel].enabled 并立即广播策略变更；禁用时对整个渠道生效。 */
export type HubChannelSwitchInput = {
  channel: ChannelId;
  enabled: boolean;
};

export type HubAdapterView = {
  channel: ChannelId;
  adapterId: string;
  account: string;
  name: string;
  state: string;
  detail: string;
  identity: string;
  updatedAt: string;
};

/** 当前生效的群聊暂时禁言条目（父插件按渠道 + 账号 + 群会话维度记录，到期自动失效）。 */
export type HubMuteView = {
  channel: ChannelId;
  account: string;
  conversationId: string;
  /** 本次禁言时长（分钟）。 */
  minutes: number;
  /** 禁言开始时间（ISO 8601）。 */
  startedAt: string;
  /** 到期自动解除时间（ISO 8601）。 */
  until: string;
  /** 距到期剩余秒数（向上取整，最小 0）。 */
  remainingSeconds: number;
};

/** 当前生效的软黑名单条目：同一机器人账号下，某个频繁 @ 机器人的发送者账号被降低触发频率并禁止引用回复。 */
export type HubSoftBlacklistView = {
  channel: ChannelId;
  account: string;
  senderId: string;
  /** 加入软黑名单时间（ISO 8601）。 */
  startedAt: string;
  /** 到期自动解除时间（ISO 8601）。 */
  until: string;
  /** 距到期剩余秒数（向上取整，最小 0）。 */
  remainingSeconds: number;
};

export type HubStatus = {
  policies: Record<ChannelId, ChannelPolicy>;
  /** 已显式配置的账号级策略覆盖（渠道 → 账号 ID → 策略）。 */
  accountPolicies: Partial<Record<ChannelId, Record<string, ChannelPolicy>>>;
  /** 子插件上报或调用 policy(channel, account) 时已知的账号 ID，用于账号级策略设置页。 */
  knownAccounts: Record<ChannelId, string[]>;
  media: HubMediaSettings;
  adapters: HubAdapterView[];
  stats: HubStats;
  recent: HubRecentEvent[];
  /** 当前仍在生效的群聊暂时禁言列表（已过期的自动清理）。 */
  mutes: HubMuteView[];
  /** 当前仍在生效的软黑名单列表（已过期的自动清理）。 */
  softBlacklist: HubSoftBlacklistView[];
};

/** 父插件通过 ctx.provide("channels-hub", ...) 暴露的纯数据服务。 */
export interface HubApi {
  /** 取某渠道默认策略；带 account 时返回该账号的有效策略（账号覆盖优先，否则继承渠道默认；渠道总开关禁用时整个渠道有效策略均为 enabled=false）。 */
  policy(channel: ChannelId, account?: string): Promise<ChannelPolicy>;
  /** 渠道级即时启停：保存 channels[channel].enabled，广播 policy-changed，返回更新后的渠道默认策略。 */
  setChannelEnabled(input: HubChannelSwitchInput): Promise<ChannelPolicy>;
  ingest(event: HubInboundEvent): Promise<HubIngestResult>;
  /** 媒体消息两阶段处理：父插件在 ingest 返回 collect，子插件物化附件后 submit 由父插件统一处理。 */
  submit(input: HubSubmitInput): Promise<HubIngestResult>;
  /** 出站文本先经过父插件的长回复转图片 / TTS 策略；子插件按返回的 plan 发送文本/语音/图片。 */
  prepareOutbound(input: HubOutboundInput): Promise<HubOutboundPlan>;
  reportAdapter(report: HubAdapterReport): Promise<void>;
  /** 平台撤回/删除事件：清理同渠道账号下该消息的待提交媒体票据与群历史条目。 */
  revoke(input: HubRevokeInput): Promise<HubRevokeResult>;
  /** 子插件移除账号时清理总览与已知账号，避免已删除账号残留。 */
  removeAdapter(input: { channel: ChannelId; account: string }): Promise<void>;
  status(): Promise<HubStatus>;
}
