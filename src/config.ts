/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 父插件统一配置：四类渠道共用同一套过滤、权限与群聊策略。 */
import {
  CHANNEL_IDS,
  type ChannelId,
  type ChannelPolicy,
  type GroupSession,
  type HubMediaSettings,
  type Permission,
  type TtsMode,
} from "../shared/contract.ts";
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../shared/accounts.ts";

export const CONFIG_FILE = "config.json";

export type HubSettings = {
  schemaVersion: 1;
  defaults: ChannelPolicy;
  channels: Record<ChannelId, ChannelPolicy>;
  /** 账号级策略覆盖（渠道 → 账号 ID → 完整策略）；不存在的账号继承 channels[channel]。 */
  accounts: Partial<Record<ChannelId, Record<string, ChannelPolicy>>>;
  media: HubMediaSettings;
};

export const DEFAULT_MEDIA: HubMediaSettings = {
  transcribeAudio: true,
  readTextFiles: true,
  maxFileBytes: 1024 * 1024,
  textFileMaxChars: 8000,
  maxAttachments: 32,
  ticketTtlSec: 120,
  maxVideoBytes: 32 * 1024 * 1024,
  cacheRetentionDays: 7,
  cacheMaxFileBytes: 16 * 1024 * 1024,
};

export const DEFAULT_POLICY: ChannelPolicy = {
  enabled: true,
  direct: true,
  group: true,
  groupRequireMention: true,
  quoteOnMention: true,
  groupSession: "member",
  followCurrentSession: false,
  permission: "ask",
  persona: "active",
  ttsMode: "auto",
  longReplyToImage: false,
  longReplyToImageThreshold: 300,
  longReplyToImageKeepText: false,
  allowUsers: [],
  allowGroups: [],
  denyUsers: [],
  denyGroups: [],
  admins: [],
  blockedKeywords: [],
  ignoredPrefixes: [],
  historyCount: 5,
  maxTextChars: 12000,
  rateLimitWindowSec: 60,
  rateLimitMax: 20,
  muteDefaultMinutes: 15,
  softBlacklistMentionLimit: 3,
  softBlacklistMinutes: 20,
  softBlacklistCooldownSec: 60,
  activeInterjectEnabled: false,
  activeInterjectChance: 5,
  activeInterjectMinMessages: 10,
  activeInterjectCooldownSec: 30,
  activeInterjectUserCooldownSec: 120,
};

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function whole(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function textList(value: unknown, maxItems = 200, maxLength = 200): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength) continue;
    seen.add(trimmed);
    if (seen.size >= maxItems) break;
  }
  return [...seen];
}

function keywordList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const seenLower = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 100) continue;
    const lower = trimmed.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    seen.add(trimmed);
    if (seen.size >= 200) break;
  }
  return [...seen];
}

function prefixList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 40 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    if (seen.size >= 50) break;
  }
  return [...seen];
}

/** 把任意来源的对象收敛成合法渠道策略；未知字段丢弃，非法值回退到 fallback。 */
function personaValue(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;
  return trimmed;
}

function channelPolicyMap(raw: unknown, channels: Record<ChannelId, ChannelPolicy>): Partial<Record<ChannelId, Record<string, ChannelPolicy>>> {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const accounts: Partial<Record<ChannelId, Record<string, ChannelPolicy>>> = {};
  for (const channel of CHANNEL_IDS) {
    const list = source[channel];
    if (!list || typeof list !== "object" || Array.isArray(list)) continue;
    const out: Record<string, ChannelPolicy> = {};
    let count = 0;
    for (const [key, value] of Object.entries(list as Record<string, unknown>)) {
      const account = sanitizeAccountId(key);
      if (!account || count >= MAX_ACCOUNTS_PER_CHANNEL) continue;
      out[account] = sanitizePolicy(value, channels[channel]);
      count += 1;
    }
    if (count) accounts[channel] = out;
  }
  return accounts;
}

/** 对齐方案术语别名：peerMode → groupSession。 */
function peerModeAlias(value: unknown): GroupSession | undefined {
  if (value === "member" || value === "per_member" || value === "per-member" || value === "perMember") return "member";
  if (value === "group" || value === "shared" || value === "per_group" || value === "per-group" || value === "perGroup") return "group";
  return undefined;
}

function blacklistField(source: Record<string, unknown>, key: "users" | "groups"): unknown {
  const box = source.blacklist && typeof source.blacklist === "object" && !Array.isArray(source.blacklist)
    ? source.blacklist as Record<string, unknown>
    : {};
  if (key === "users") return box.users ?? box.userIds ?? box.members;
  return box.groups ?? box.groupIds ?? box.chats;
}

function whitelistField(source: Record<string, unknown>, key: "users" | "groups"): unknown {
  const box = source.whitelist && typeof source.whitelist === "object" && !Array.isArray(source.whitelist)
    ? source.whitelist as Record<string, unknown>
    : {};
  if (key === "users") return box.users ?? box.userIds ?? box.members;
  return box.groups ?? box.groupIds ?? box.chats;
}

function listOrAlias(primary: unknown, alias: unknown, fallback: string[], normalize: (value: unknown) => string[]): string[] {
  if (Array.isArray(primary)) return normalize(primary);
  if (Array.isArray(alias)) return normalize(alias);
  return fallback.slice();
}

export function sanitizePolicy(raw: unknown, fallback: ChannelPolicy = DEFAULT_POLICY): ChannelPolicy {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const permission = source.permission;
  const groupSessionRaw = source.groupSession !== undefined ? source.groupSession : peerModeAlias(source.peerMode);
  const ttsMode = source.ttsMode;
  const groupRequireMention = source.groupRequireMention !== undefined ? flag(source.groupRequireMention, fallback.groupRequireMention)
    : flag(source.requireMention, fallback.groupRequireMention);
  const aliasPeer = peerModeAlias(source.peerMode);
  const normalizedGroupSession = groupSessionRaw === "group" || groupSessionRaw === "member" ? groupSessionRaw as GroupSession : (aliasPeer ?? fallback.groupSession);
  return {
    enabled: flag(source.enabled, fallback.enabled),
    direct: flag(source.direct, fallback.direct),
    group: flag(source.group, fallback.group),
    groupRequireMention,
    quoteOnMention: flag(source.quoteOnMention, fallback.quoteOnMention),
    groupSession: normalizedGroupSession,
    followCurrentSession: flag(source.followCurrentSession, fallback.followCurrentSession),
    permission: permission === "off" || permission === "ask" || permission === "full" ? permission as Permission : fallback.permission,
    persona: personaValue(source.persona, fallback.persona),
    ttsMode: ttsMode === "off" || ttsMode === "voice_only" || ttsMode === "voice_and_text" || ttsMode === "auto" ? ttsMode as TtsMode : fallback.ttsMode,
    longReplyToImage: flag(source.longReplyToImage, fallback.longReplyToImage),
    longReplyToImageThreshold: whole(source.longReplyToImageThreshold, fallback.longReplyToImageThreshold, 50, 5000),
    longReplyToImageKeepText: flag(source.longReplyToImageKeepText, fallback.longReplyToImageKeepText),
    allowUsers: listOrAlias(source.allowUsers, whitelistField(source, "users"), fallback.allowUsers, (list) => textList(list)),
    allowGroups: listOrAlias(source.allowGroups, whitelistField(source, "groups"), fallback.allowGroups, (list) => textList(list)),
    denyUsers: listOrAlias(source.denyUsers, blacklistField(source, "users"), fallback.denyUsers, (list) => textList(list)),
    denyGroups: listOrAlias(source.denyGroups, blacklistField(source, "groups"), fallback.denyGroups, (list) => textList(list)),
    admins: Array.isArray(source.admins) ? textList(source.admins) : fallback.admins.slice(),
    blockedKeywords: Array.isArray(source.blockedKeywords) ? keywordList(source.blockedKeywords) : fallback.blockedKeywords.slice(),
    ignoredPrefixes: Array.isArray(source.ignoredPrefixes) ? prefixList(source.ignoredPrefixes) : fallback.ignoredPrefixes.slice(),
    historyCount: whole(source.historyCount, fallback.historyCount, 0, 50),
    maxTextChars: whole(source.maxTextChars, fallback.maxTextChars, 100, 15000),
    rateLimitWindowSec: whole(source.rateLimitWindowSec, fallback.rateLimitWindowSec, 5, 3600),
    rateLimitMax: whole(source.rateLimitMax, fallback.rateLimitMax, 0, 1000),
    muteDefaultMinutes: whole(source.muteDefaultMinutes, fallback.muteDefaultMinutes, 1, 1440),
    softBlacklistMentionLimit: whole(source.softBlacklistMentionLimit, fallback.softBlacklistMentionLimit, 0, 100),
    softBlacklistMinutes: whole(source.softBlacklistMinutes, fallback.softBlacklistMinutes, 1, 1440),
    softBlacklistCooldownSec: whole(source.softBlacklistCooldownSec, fallback.softBlacklistCooldownSec, 5, 3600),
    activeInterjectEnabled: flag(source.activeInterjectEnabled, fallback.activeInterjectEnabled),
    activeInterjectChance: whole(source.activeInterjectChance, fallback.activeInterjectChance, 1, 100),
    activeInterjectMinMessages: whole(source.activeInterjectMinMessages, fallback.activeInterjectMinMessages, 0, 100),
    activeInterjectCooldownSec: whole(source.activeInterjectCooldownSec, fallback.activeInterjectCooldownSec, 0, 3600),
    activeInterjectUserCooldownSec: whole(source.activeInterjectUserCooldownSec, fallback.activeInterjectUserCooldownSec, 0, 3600),
  };
}

export function sanitizeMedia(raw: unknown, fallback: HubMediaSettings = DEFAULT_MEDIA): HubMediaSettings {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    transcribeAudio: flag(source.transcribeAudio, fallback.transcribeAudio),
    readTextFiles: flag(source.readTextFiles, fallback.readTextFiles),
    maxFileBytes: whole(source.maxFileBytes, fallback.maxFileBytes, 1024, 4 * 1024 * 1024),
    textFileMaxChars: whole(source.textFileMaxChars, fallback.textFileMaxChars, 100, 12000),
    maxAttachments: whole(source.maxAttachments, fallback.maxAttachments, 1, 32),
    ticketTtlSec: whole(source.ticketTtlSec, fallback.ticketTtlSec, 10, 600),
    maxVideoBytes: whole(source.maxVideoBytes, fallback.maxVideoBytes, 64 * 1024, 64 * 1024 * 1024),
    cacheRetentionDays: whole(source.cacheRetentionDays, fallback.cacheRetentionDays, 1, 365),
    cacheMaxFileBytes: whole(source.cacheMaxFileBytes, fallback.cacheMaxFileBytes, 64 * 1024, 64 * 1024 * 1024),
  };
}

export function sanitizeSettings(raw: unknown): HubSettings {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const defaults = sanitizePolicy(source.defaults, DEFAULT_POLICY);
  const rawChannels = source.channels && typeof source.channels === "object" && !Array.isArray(source.channels)
    ? source.channels as Record<string, unknown>
    : {};
  const channels = {} as Record<ChannelId, ChannelPolicy>;
  for (const id of CHANNEL_IDS) channels[id] = sanitizePolicy(rawChannels[id], defaults);
  const accounts = channelPolicyMap(source.accounts, channels);
  const media = sanitizeMedia(source.media, DEFAULT_MEDIA);
  return { schemaVersion: 1, defaults, channels, accounts, media };
}

export function clonePolicy(policy: ChannelPolicy): ChannelPolicy {
  return {
    ...policy,
    allowUsers: [...policy.allowUsers],
    allowGroups: [...policy.allowGroups],
    denyUsers: [...policy.denyUsers],
    denyGroups: [...policy.denyGroups],
    admins: [...policy.admins],
    blockedKeywords: [...policy.blockedKeywords],
    ignoredPrefixes: [...policy.ignoredPrefixes],
  };
}

export function cloneSettings(settings: HubSettings): HubSettings {
  const channels = {} as Record<ChannelId, ChannelPolicy>;
  for (const id of CHANNEL_IDS) channels[id] = clonePolicy(settings.channels[id]);
  const accounts: Partial<Record<ChannelId, Record<string, ChannelPolicy>>> = {};
  for (const channel of CHANNEL_IDS) {
    const map = settings.accounts[channel];
    if (!map) continue;
    const copy: Record<string, ChannelPolicy> = {};
    for (const [account, policy] of Object.entries(map)) copy[account] = clonePolicy(policy);
    accounts[channel] = copy;
  }
  return { schemaVersion: 1, defaults: clonePolicy(settings.defaults), channels, accounts, media: { ...settings.media } };
}
