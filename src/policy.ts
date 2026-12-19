/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 父插件统一入站策略：平台无关的纯函数，便于逐条测试。 */
import {
  type ChannelId,
  type ChannelPolicy,
  type HubDropReason,
  type HubInboundEvent,
  type HubQuote,
} from "../shared/contract.ts";
import { cleanInboundText, truncateText } from "../shared/text.ts";

export const MAX_HOST_TEXT = 15900;

const CONTROL = /[\u0000-\u001f\u007f]/;

/** 校验并修剪一个平台标识；peer 用冒号分段，所以标识里禁止冒号与控制字符。 */
export function cleanIdentifier(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || CONTROL.test(trimmed) || trimmed.includes(":")) return null;
  return trimmed;
}

function optionalToken(value: unknown, max = 200): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** 收敛子插件传入的引用摘要；空对象返回 undefined，保持旧事件不带 quote 时行为不变。 */
export function normalizeQuote(raw: unknown): HubQuote | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const messageId = optionalToken(source.messageId);
  const senderId = optionalToken(source.senderId);
  const senderName = cleanText(source.senderName, 80);
  const text = typeof source.text === "string" ? source.text.slice(0, 2000) : "";
  const hasMedia = source.hasMedia === true;
  if (!messageId && !senderId && !senderName && !text && !hasMedia) return undefined;
  return {
    ...(messageId ? { messageId } : {}),
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(text ? { text } : {}),
    ...(hasMedia ? { hasMedia: true } : {}),
  };
}

export type NormalizedEvent = {
  channel: ChannelId;
  account: string;
  kind: "direct" | "group";
  conversationId: string;
  senderId: string;
  senderName: string;
  messageId: string;
  text: string;
  mentioned: boolean;
  atMentioned: boolean;
  fromSelf: boolean;
  hasMedia: boolean;
  quote?: HubQuote;
  replyTo?: string;
  timestamp: number;
};

export function normalizeEvent(raw: unknown, channelIds: readonly ChannelId[]): NormalizedEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as Partial<HubInboundEvent>;
  if (typeof event.channel !== "string" || !channelIds.includes(event.channel as ChannelId)) return null;
  if (event.kind !== "direct" && event.kind !== "group") return null;
  const account = cleanIdentifier(event.account, 200);
  const conversationId = cleanIdentifier(event.conversationId, 200);
  const senderId = cleanIdentifier(event.senderId, 200);
  const messageId = cleanIdentifier(event.messageId, 200);
  if (!account || !conversationId || !senderId || !messageId) return null;
  const text = cleanInboundText(typeof event.text === "string" ? event.text : "");
  const quote = normalizeQuote(event.quote);
  const replyTo = optionalToken(event.replyTo) || quote?.messageId || "";
  const senderName = typeof event.senderName === "string"
    ? event.senderName.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
    : "";
  const timestamp = Number.isFinite(Number(event.timestamp)) && Number(event.timestamp) > 0 ? Number(event.timestamp) : Date.now();
  const mentioned = event.mentioned === true;
  const atMentioned = event.atMentioned === true || (event.atMentioned === undefined && mentioned);
  return {
    channel: event.channel as ChannelId,
    account,
    kind: event.kind,
    conversationId,
    senderId,
    senderName,
    messageId,
    text,
    mentioned,
    atMentioned,
    fromSelf: event.fromSelf === true,
    hasMedia: event.hasMedia === true,
    ...(quote ? { quote } : {}),
    replyTo,
    timestamp,
  };
}

export function peerFor(event: Pick<NormalizedEvent, "kind" | "conversationId" | "senderId">, policy: ChannelPolicy): string {
  if (event.kind === "direct") return "direct:" + event.conversationId;
  return policy.groupSession === "member"
    ? "group:" + event.conversationId + ":" + event.senderId
    : "group:" + event.conversationId;
}

export type Decision =
  | { action: "drop"; reason: HubDropReason; isAdmin?: boolean }
  | { action: "observe"; reason: "not_mentioned"; text: string; isAdmin: boolean }
  | { action: "dispatch"; text: string; peer: string; isAdmin: boolean };

const TRUNCATED_SUFFIX = "\n…[消息过长，已截断]";

export function limitText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(1, maxChars - TRUNCATED_SUFFIX.length);
  return truncateText(text, keep) + TRUNCATED_SUFFIX;
}

/** 纯策略判定：不含去重、限频计数、历史与限频状态。 */
export function decide(event: NormalizedEvent, policy: ChannelPolicy): Decision {
  if (event.fromSelf) return { action: "drop", reason: "self" };
  if (!policy.enabled) return { action: "drop", reason: "channel_disabled" };
  if (event.kind === "direct" && !policy.direct) return { action: "drop", reason: "direct_disabled" };
  if (event.kind === "group" && !policy.group) return { action: "drop", reason: "group_disabled" };

  // 黑名单优先级最高：命中的用户/群聊直接丢弃，不管是否 @ 机器人、是否为管理员；
  // 不会进入群历史、不会触发主动插话 Router、不会下载附件或调用模型。
  if (policy.denyUsers.includes(event.senderId)) return { action: "drop", reason: "user_denied" };
  if (event.kind === "group" && policy.denyGroups.includes(event.conversationId)) return { action: "drop", reason: "group_denied" };

  const isAdmin = policy.admins.includes(event.senderId);
  if (!isAdmin) {
    if (policy.allowUsers.length && !policy.allowUsers.includes(event.senderId)) return { action: "drop", reason: "user_not_allowed" };
    if (event.kind === "group" && policy.allowGroups.length && !policy.allowGroups.includes(event.conversationId)) {
      return { action: "drop", reason: "group_not_allowed" };
    }
  }

  const clean = limitText(cleanInboundText(event.text), policy.maxTextChars);
  if (clean && policy.ignoredPrefixes.some((prefix) => clean.startsWith(prefix))) {
    return { action: "drop", reason: "ignored_prefix" };
  }
  if (clean) {
    const lower = clean.toLowerCase();
    if (policy.blockedKeywords.some((keyword) => keyword && lower.includes(keyword.toLowerCase()))) {
      return { action: "drop", reason: "blocked_keyword" };
    }
  }

  if (event.kind === "group" && policy.groupRequireMention && !event.mentioned) {
    return { action: "observe", reason: "not_mentioned", text: clean, isAdmin };
  }
  if (!clean && !event.hasMedia) return { action: "drop", reason: "empty" };

  return { action: "dispatch", text: clean, peer: peerFor(event, policy), isAdmin };
}
