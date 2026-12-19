/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CHANNEL_IDS } from "../shared/contract.ts";
import { DEFAULT_POLICY, clonePolicy, sanitizePolicy, sanitizeSettings } from "../src/config.ts";
import { decide, limitText, normalizeEvent, peerFor, type NormalizedEvent } from "../src/policy.ts";

function event(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
    senderName: "小明", messageId: "m1", text: "你好", mentioned: false, atMentioned: false, fromSelf: false,
    hasMedia: false, timestamp: 1_700_000_000_000, ...overrides,
  };
}

test("sanitizeSettings 为四类渠道补齐策略，并按 defaults 逐字段回退", () => {
  const settings = sanitizeSettings({
    defaults: { permission: "full", allowUsers: ["u1", " u1 ", "", 3, "x".repeat(300)], historyCount: 999 },
    channels: { qq: { permission: "off", groupRequireMention: false }, telegram: { blockedKeywords: ["广告", "广告", " 广告 "] } },
  });
  assert.deepEqual(Object.keys(settings.channels).sort(), [...CHANNEL_IDS].sort());
  assert.equal(settings.defaults.permission, "full");
  assert.deepEqual(settings.defaults.allowUsers, ["u1"]);
  assert.equal(settings.defaults.historyCount, 50);
  assert.equal(settings.channels.qq.permission, "off");
  assert.equal(settings.channels.qq.groupRequireMention, false);
  assert.equal(settings.channels.qq.historyCount, 50, "未写字段回退到 defaults");
  assert.equal(settings.channels.feishu.permission, "full");
  assert.deepEqual(settings.channels.telegram.blockedKeywords, ["广告"]);
});

test("sanitizePolicy 丢弃未知字段并收敛非法枚举/数值/前缀", () => {
  const policy = sanitizePolicy({
    enabled: "yes", direct: false, group: 1, permission: "root", groupSession: "channel",
    historyCount: -5, maxTextChars: 999999, rateLimitWindowSec: 1, rateLimitMax: -1,
    activeInterjectEnabled: true, activeInterjectChance: 999, activeInterjectMinMessages: -3,
    activeInterjectCooldownSec: 0, activeInterjectUserCooldownSec: 999999,
    ignoredPrefixes: ["#", "#", "x".repeat(100), 5], unknownField: "ignored",
  });
  assert.equal(DEFAULT_POLICY.ttsMode, "auto", "默认由 Agent 自主选择文字或语音");
  assert.equal(sanitizePolicy({ ttsMode: "auto" }).ttsMode, "auto");
  assert.equal(sanitizePolicy({ ttsMode: "bogus" }).ttsMode, "auto");
  assert.equal(policy.enabled, DEFAULT_POLICY.enabled);
  assert.equal(policy.direct, false);
  assert.equal(policy.group, DEFAULT_POLICY.group);
  assert.equal(policy.permission, DEFAULT_POLICY.permission);
  assert.equal(policy.groupSession, DEFAULT_POLICY.groupSession);
  assert.equal(policy.historyCount, 0);
  assert.equal(policy.maxTextChars, 15000);
  assert.equal(policy.rateLimitWindowSec, 5);
  assert.equal(policy.rateLimitMax, 0);
  assert.equal(policy.activeInterjectEnabled, true);
  assert.equal(policy.activeInterjectChance, 100);
  assert.equal(policy.activeInterjectMinMessages, 0);
  assert.equal(policy.activeInterjectCooldownSec, 0);
  assert.equal(policy.activeInterjectUserCooldownSec, 3600);
  assert.equal(DEFAULT_POLICY.activeInterjectEnabled, false, "主动插话默认关闭");
  assert.equal(DEFAULT_POLICY.activeInterjectChance, 5);
  assert.equal(DEFAULT_POLICY.activeInterjectMinMessages, 10);
  assert.deepEqual(policy.ignoredPrefixes, ["#"]);
  assert.equal(Object.hasOwn(policy, "unknownField"), false);
});

test("normalizeEvent 拒绝缺字段/带冒号/控制字符的标识，并保留合法事件", () => {
  assert.equal(normalizeEvent(null, CHANNEL_IDS), null);
  assert.equal(normalizeEvent({ channel: "slack", kind: "direct", account: "a", conversationId: "1", senderId: "2", messageId: "3" }, CHANNEL_IDS), null);
  assert.equal(normalizeEvent({ channel: "qq", kind: "channel", account: "a", conversationId: "1", senderId: "2", messageId: "3" }, CHANNEL_IDS), null);
  assert.equal(normalizeEvent({ channel: "qq", kind: "direct", account: "a", conversationId: "1:2", senderId: "2", messageId: "3" }, CHANNEL_IDS), null);
  assert.equal(normalizeEvent({ channel: "qq", kind: "direct", account: "a", conversationId: "1", senderId: "bad\nid", messageId: "3" }, CHANNEL_IDS), null);
  assert.equal(normalizeEvent({ channel: "qq", kind: "direct", account: "a", conversationId: "1", senderId: "2", messageId: "" }, CHANNEL_IDS), null);
  const ok = normalizeEvent({ channel: "telegram", kind: "group", account: " acc ", conversationId: "-1001", senderId: "42", messageId: "9", text: "hi", mentioned: 1, hasMedia: true, senderName: "  Alice\nBot  " }, CHANNEL_IDS);
  assert.ok(ok);
  assert.equal(ok.account, "acc");
  assert.equal(ok.mentioned, false);
  assert.equal(ok.hasMedia, true);
  assert.equal(ok.senderName, "Alice Bot");
});

test("decide 处理启停、单聊群聊开关与空消息", () => {
  const policy = clonePolicy(DEFAULT_POLICY);
  assert.equal((decide(event({ fromSelf: true }), policy) as any).reason, "self");
  assert.equal((decide(event(), { ...policy, enabled: false }) as any).reason, "channel_disabled");
  assert.equal((decide(event(), { ...policy, direct: false }) as any).reason, "direct_disabled");
  assert.equal((decide(event({ kind: "group", mentioned: true }), { ...policy, group: false }) as any).reason, "group_disabled");
  assert.equal((decide(event({ text: "   " }), policy) as any).reason, "empty");
  assert.equal((decide(event({ text: "", hasMedia: true }), policy) as any).action, "dispatch");
});

test("decide 的白名单/黑名单与管理员例外", () => {
  const base: NormalizedEvent = event({ kind: "group", mentioned: true, conversationId: "g1", senderId: "u1" });
  const restricted = { ...clonePolicy(DEFAULT_POLICY), allowUsers: ["u1"], allowGroups: ["g1"], denyUsers: ["u9"], denyGroups: ["g9"] };
  assert.equal((decide(base, { ...restricted, allowUsers: ["u2"] }) as any).reason, "user_not_allowed");
  assert.equal((decide(base, { ...restricted, allowGroups: ["g2"] }) as any).reason, "group_not_allowed");
  assert.equal((decide(base, restricted) as any).action, "dispatch");
  assert.equal((decide(base, { ...restricted, denyUsers: ["u1"] }) as any).reason, "user_denied");
  assert.equal((decide(base, { ...restricted, denyGroups: ["g1"] }) as any).reason, "group_denied");
  // 管理员无视允许列表，但黑名单优先级最高：命中黑名单的管理员同样直接丢弃
  assert.equal((decide(base, { ...restricted, allowUsers: ["u2"], allowGroups: ["g2"], admins: ["u1"] }) as any).action, "dispatch");
  assert.equal((decide(base, { ...restricted, admins: ["u1"], denyUsers: ["u1"] }) as any).reason, "user_denied");
  assert.equal((decide(base, { ...restricted, admins: ["u1"], denyGroups: ["g1"] }) as any).reason, "group_denied");
  // 单聊不检查群名单
  assert.equal((decide(event({ senderId: "u1" }), { ...restricted, allowUsers: ["u1"], denyGroups: ["g1"] }) as any).action, "dispatch");
});

test("decide 黑名单优先于 @ 触发：命中用户黑名单时无论是否 @ 都直接丢弃", () => {
  const policy = { ...clonePolicy(DEFAULT_POLICY), denyUsers: ["bad"], denyGroups: ["bad-group"] };
  // 群聊 @ 机器人 → 仍按 user_denied 丢弃，不进入 dispatch
  const atEvent = event({ kind: "group", conversationId: "g1", senderId: "bad", mentioned: true, atMentioned: true });
  assert.deepEqual(decide(atEvent, policy), { action: "drop", reason: "user_denied" });
  // 群聊未 @（即使开启主动插话/全量消息）→ 也是 drop 而不是 observe/dispatch
  const quiet = event({ kind: "group", conversationId: "g1", senderId: "bad", mentioned: false, atMentioned: false });
  assert.deepEqual(decide(quiet, policy), { action: "drop", reason: "user_denied" });
  const noRequireMention = { ...policy, groupRequireMention: false };
  assert.deepEqual(decide({ ...quiet, text: "随便聊" }, noRequireMention), { action: "drop", reason: "user_denied" });
  // 单聊黑名单同样直接丢弃
  assert.deepEqual(decide(event({ kind: "direct", senderId: "bad", mentioned: false }), policy), { action: "drop", reason: "user_denied" });
  // 群黑名单：管理员在该群 @ 也直接丢弃
  const adminAt = event({ kind: "group", conversationId: "bad-group", senderId: "admin", mentioned: true, atMentioned: true });
  assert.deepEqual(decide(adminAt, { ...policy, admins: ["admin"] }), { action: "drop", reason: "group_denied" });
});

test("decide 的前缀、屏蔽关键词、群聊未 @ 观察与 peer 生成", () => {
  const policy = clonePolicy(DEFAULT_POLICY);
  assert.equal((decide(event({ text: "#帮助" }), { ...policy, ignoredPrefixes: ["#"] }) as any).reason, "ignored_prefix");
  assert.equal((decide(event({ text: "这里有 广告 内容" }), { ...policy, blockedKeywords: ["广告"] }) as any).reason, "blocked_keyword");
  const observed = decide(event({ kind: "group", text: "大家好" }), policy);
  assert.deepEqual(observed, { action: "observe", reason: "not_mentioned", text: "大家好", isAdmin: false });
  const mentioned = decide(event({ kind: "group", text: "  @机器人 你好  ", mentioned: true }), { ...policy, groupSession: "member" });
  assert.equal(mentioned.action, "dispatch");
  assert.equal((mentioned as any).text, "@机器人 你好");
  assert.equal((mentioned as any).peer, "group:100:200");
  assert.equal(peerFor({ kind: "group", conversationId: "100", senderId: "200" }, { ...policy, groupSession: "group" }), "group:100");
  assert.equal(peerFor({ kind: "direct", conversationId: "100", senderId: "200" }, policy), "direct:100");
  // 关闭 @ 要求后，群里普通消息直接派发
  assert.equal((decide(event({ kind: "group", mentioned: false, text: "hi" }), { ...policy, groupRequireMention: false }) as any).action, "dispatch");
});

test("sanitizeSettings 支持账号级策略覆盖与人格路由；非法账号键/人格回退", () => {
  const settings = sanitizeSettings({
    channels: { qq: { persona: "work", permission: "ask" } },
    accounts: {
      qq: {
        "qq-main": { permission: "full", persona: "whale" },
        "bad id": { permission: "full" },
        ":bad": { permission: "full" },
        "qq-alt": { persona: "", ttsMode: "voice_only" },
      },
      telegram: { "tg-main": { ttsMode: "voice_only" } },
    },
  });
  assert.equal(settings.channels.qq.persona, "work");
  assert.deepEqual(Object.keys(settings.accounts.qq ?? {}).sort(), ["qq-alt", "qq-main"]);
  assert.equal(settings.accounts.qq!["qq-main"].persona, "whale");
  assert.equal(settings.accounts.qq!["qq-main"].permission, "full");
  assert.equal(settings.accounts.qq!["qq-alt"].persona, "work", "空人格回退到渠道默认");
  assert.equal(settings.accounts.qq!["qq-alt"].ttsMode, "voice_only");
  assert.equal(settings.accounts.telegram!["tg-main"].permission, "ask", "未写字段回退到渠道默认");
  // 默认 persona 为 active
  const defaults = sanitizeSettings({});
  assert.equal(defaults.channels.qq.persona, "active");
  assert.deepEqual(defaults.accounts, {});
  // cloneSettings 深拷贝账号覆盖
  const cloned = sanitizeSettings(settings);
  cloned.accounts.qq!["qq-main"].admins.push("hacker");
  assert.deepEqual(settings.accounts.qq!["qq-main"].admins, []);
  // 超过 20 个账号只保留前 20 个
  const many = sanitizeSettings({ accounts: { qq: Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["acct-" + i, { permission: "full" }])) } });
  assert.equal(Object.keys(many.accounts.qq ?? {}).length, 20);
});

test("sanitizePolicy 长回复转图片默认关闭，阈值收敛到 50–5000，保留文字版开关独立", () => {
  assert.equal(DEFAULT_POLICY.longReplyToImage, false);
  assert.equal(DEFAULT_POLICY.longReplyToImageThreshold, 300);
  assert.equal(DEFAULT_POLICY.longReplyToImageKeepText, false);
  const low = sanitizePolicy({ longReplyToImage: true, longReplyToImageThreshold: 1, longReplyToImageKeepText: true });
  assert.equal(low.longReplyToImage, true);
  assert.equal(low.longReplyToImageThreshold, 50);
  assert.equal(low.longReplyToImageKeepText, true);
  assert.equal(sanitizePolicy({ longReplyToImageThreshold: 99999 }).longReplyToImageThreshold, 5000);
  assert.equal(sanitizePolicy({ longReplyToImageThreshold: "abc" }).longReplyToImageThreshold, 300);
  assert.equal(sanitizePolicy({ longReplyToImage: "yes" }).longReplyToImage, false);
  const cloned = sanitizeSettings({ channels: { qq: { longReplyToImage: true, longReplyToImageThreshold: 120, longReplyToImageKeepText: true } } });
  assert.equal(cloned.channels.qq.longReplyToImage, true);
  assert.equal(cloned.channels.qq.longReplyToImageThreshold, 120);
  assert.equal(cloned.channels.qq.longReplyToImageKeepText, true);
});

test("normalizeEvent 保留可选 quote/replyTo；decide 清洗卡/表情/撤回噪音", () => {
  const normalized = normalizeEvent({
    channel: "qq", kind: "group", account: "acc", conversationId: "g1", senderId: "u1", messageId: "m1",
    text: "继续", mentioned: true, replyTo: " q1 ", quote: { messageId: "q1", senderId: "bot", senderName: " 小号 ", text: "上一条", hasMedia: true },
  }, CHANNEL_IDS);
  assert.ok(normalized);
  assert.equal(normalized!.replyTo, "q1");
  assert.deepEqual(normalized!.quote, { messageId: "q1", senderId: "bot", senderName: "小号", text: "上一条", hasMedia: true });
  // quote.messageId 可回填 replyTo；空 quote 被忽略，旧事件形状不变
  const fallback = normalizeEvent({
    channel: "qq", kind: "direct", account: "acc", conversationId: "1", senderId: "2", messageId: "3",
    quote: { messageId: "q9", text: "被引用" }, replyTo: "",
  }, CHANNEL_IDS);
  assert.equal(fallback?.replyTo, "q9");
  const legacy = normalizeEvent({ channel: "qq", kind: "direct", account: "acc", conversationId: "1", senderId: "2", messageId: "3" }, CHANNEL_IDS);
  assert.equal(legacy?.quote, undefined);
  assert.equal(legacy?.replyTo, "");
  assert.equal(normalizeEvent({ channel: "qq", kind: "direct", account: "acc", conversationId: "1", senderId: "2", messageId: "3", quote: {} }, CHANNEL_IDS)?.quote, undefined);
  // 噪音清洗在策略判定时生效：纯噪音按空消息丢弃
  const policy = clonePolicy(DEFAULT_POLICY);
  assert.equal((decide(event({ text: "<xml><msg>卡片</msg></xml> [CQ:face,id=1] [表情]" }), policy) as any).reason, "empty");
  const cleaned = decide(event({ text: "小明撤回了一条消息\n[CQ:xml,data=x] 真正的正文 [微笑]" }), policy);
  assert.equal(cleaned.action, "dispatch");
  if (cleaned.action === "dispatch") assert.equal(cleaned.text, "真正的正文");
});

test("配置术语别名：peerMode / requireMention / blacklist / whitelist 对齐到规范字段，规范字段优先", () => {
  const aliased = sanitizePolicy({
    peerMode: "shared", requireMention: false,
    blacklist: { users: ["bad-u", "bad-u"], groups: ["bad-g"] },
    whitelist: { users: ["ok-u"], groups: ["ok-g"] },
  });
  assert.equal(aliased.groupSession, "group");
  assert.equal(aliased.groupRequireMention, false);
  assert.deepEqual(aliased.denyUsers, ["bad-u"]);
  assert.deepEqual(aliased.denyGroups, ["bad-g"]);
  assert.deepEqual(aliased.allowUsers, ["ok-u"]);
  assert.deepEqual(aliased.allowGroups, ["ok-g"]);
  assert.equal(sanitizePolicy({ peerMode: "per_member" }).groupSession, "member");
  assert.equal(sanitizePolicy({ peerMode: "per-group" }).groupSession, "group");
  // 规范字段存在时忽略别名
  const canonical = sanitizePolicy({
    groupSession: "member", peerMode: "shared", groupRequireMention: true, requireMention: false,
    denyUsers: ["u1"], blacklist: { users: ["u2"] },
  });
  assert.equal(canonical.groupSession, "member");
  assert.equal(canonical.groupRequireMention, true);
  assert.deepEqual(canonical.denyUsers, ["u1"]);
  // 未知别名回退 fallback；别名输出不污染策略对象
  const fallback = sanitizePolicy({ peerMode: "weird" });
  assert.equal(fallback.groupSession, DEFAULT_POLICY.groupSession);
  assert.equal(Object.hasOwn(fallback, "peerMode"), false);
  assert.equal(Object.hasOwn(fallback, "blacklist"), false);
});

test("normalizeEvent 保留 atMentioned：显式 false 表示非 @ 触发，缺省时 mentioned=true 兼容视为 @ 触发", () => {
  const base = { channel: "qq", account: "acc", kind: "group", conversationId: "g1", senderId: "u1", messageId: "m1", text: "你好", mentioned: true };
  const named = normalizeEvent({ ...base, atMentioned: false }, CHANNEL_IDS)!;
  assert.equal(named.mentioned, true);
  assert.equal(named.atMentioned, false, "回复机器人/称呼机器人等非 @ 触发的 mentioned=true 不应视为 atMentioned");
  const legacy = normalizeEvent({ ...base }, CHANNEL_IDS)!;
  assert.equal(legacy.atMentioned, true, "旧子插件未提供 atMentioned 时按 mentioned 兼容");
  const at = normalizeEvent({ ...base, atMentioned: true }, CHANNEL_IDS)!;
  assert.equal(at.atMentioned, true);
  const plain = normalizeEvent({ ...base, mentioned: false, atMentioned: false }, CHANNEL_IDS)!;
  assert.equal(plain.atMentioned, false);
});

test("limitText 截断并保留代理对，超长正文不突破上限", () => {
  assert.equal(limitText("short", 100), "short");
  const long = "a".repeat(200);
  const limited = limitText(long, 50);
  assert.ok(limited.length <= 50);
  assert.ok(limited.endsWith("[消息过长，已截断]"));
  const emoji = "😀".repeat(50);
  const cut = limitText(emoji, 41);
  assert.ok(cut.length <= 41);
  assert.equal(cut.includes("\uFFFD"), false);
});
