/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../src/hub.ts";
import { DEFAULT_MEDIA, DEFAULT_POLICY, sanitizePolicy, sanitizeSettings, type HubSettings } from "../src/config.ts";
import type { ChannelPolicy, HubInboundEvent } from "../shared/contract.ts";
import { registerTools } from "../src/tools.ts";
import { PNG_1X1, bytesResponse, fakeContext } from "./helpers.ts";

const NOW = 1_700_000_000_000;

function settingsWith(overrides: Partial<ChannelPolicy> = {}, channel: "qq" | "telegram" | "discord" | "feishu" = "qq"): HubSettings {
  const settings = sanitizeSettings({ defaults: DEFAULT_POLICY });
  settings.channels[channel] = { ...settings.channels[channel], ...overrides };
  return settings;
}

function event(overrides: Partial<HubInboundEvent> = {}): HubInboundEvent {
  return {
    channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
    senderName: "小明", messageId: "m1", text: "你好", mentioned: false, hasMedia: false,
    timestamp: NOW, ...overrides,
  };
}

/** 消息渠道中心工具的预期错误应返回 { ok:false, error }，而不是向宿主抛异常。 */
async function expectToolError(run: () => unknown, pattern: RegExp): Promise<Record<string, any>> {
  const result = await Promise.resolve(run()) as Record<string, any> | undefined;
  assert.equal(result?.ok, false, "工具错误应返回 ok:false 而不是抛出异常");
  assert.match(String(result?.error ?? ""), pattern);
  return result!;
}

test("单聊放行：生成 direct peer、senderProfile 并累计统计", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const result = await hub.ingest(event());
  assert.equal(result.action, "dispatch");
  if (result.action !== "dispatch") return;
  assert.equal(result.peer, "direct:100");
  assert.equal(result.message.peer, "direct:100");
  assert.equal(result.message.sender, "200");
  assert.deepEqual(result.message.senderProfile, { nickname: "小明" });
  assert.equal(result.message.messageId, "m1");
  assert.equal(result.message.text, "你好");
  assert.equal(result.historyApplied, false);
  const status = await hub.status();
  assert.equal(status.stats.total, 1);
  assert.equal(status.stats.dispatched, 1);
  assert.equal(status.stats.dropped, 0);
  assert.equal(status.recent[0].action, "dispatch");
  assert.equal(status.recent[0].preview, "你好");
});

test("去重：同渠道同账号同 messageId 只放行一次；不同账号/渠道互不影响", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  assert.equal((await hub.ingest(event())).action, "dispatch");
  const duplicate = await hub.ingest(event());
  assert.equal(duplicate.action, "drop");
  if (duplicate.action === "drop") {
    assert.equal(duplicate.reason, "duplicate");
    assert.equal(duplicate.duplicate, true);
  }
  assert.equal((await hub.ingest(event({ account: "other" }))).action, "dispatch");
  assert.equal((await hub.ingest(event({ channel: "telegram" }))).action, "dispatch");
  assert.equal((await hub.ingest(event({ messageId: "m2" }))).action, "dispatch");
  assert.equal((await hub.status()).stats.byReason.duplicate, 1);
});

test("非法事件、自己消息、关闭渠道都计数并丢弃", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const invalid = await hub.ingest({ channel: "qq", account: "acc", kind: "direct", conversationId: "bad:id", senderId: "u", messageId: "m" } as any);
  assert.equal(invalid.action, "drop");
  if (invalid.action === "drop") assert.equal(invalid.reason, "invalid");
  const self = await hub.ingest(event({ fromSelf: true }));
  if (self.action === "drop") assert.equal(self.reason, "self");
  const disabled = new Hub({ settings: settingsWith({ enabled: false }), now: () => NOW });
  const dropped = await disabled.ingest(event());
  if (dropped.action === "drop") assert.equal(dropped.reason, "channel_disabled");
  const status = await hub.status();
  assert.equal(status.stats.total, 1, "非法事件在归一化前拒绝，不计入 total；自己消息计入");
  assert.equal(status.stats.byReason.invalid, 1);
  assert.equal(status.stats.byReason.self, 1);
});

test("群聊未 @ 消息只进历史并返回 observed，不进统计的 dispatched", async () => {
  let clock = NOW;
  const hub = new Hub({ settings: settingsWith(), now: () => clock });
  const first = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", senderName: "阿明", messageId: "a1", text: "今天吃什么" }));
  assert.equal(first.action, "drop");
  if (first.action === "drop") {
    assert.equal(first.reason, "not_mentioned");
    assert.equal(first.observed, true);
  }
  clock += 60_000;
  const second = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u2", senderName: "小红", messageId: "a2", text: "随便" }));
  assert.equal(second.action, "drop");
  clock += 60_000;
  const third = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u3", senderName: "沫沫", messageId: "a3", text: "你帮我们定一个", mentioned: true }));
  assert.equal(third.action, "dispatch");
  if (third.action !== "dispatch") return;
  assert.equal(third.historyApplied, true);
  assert.equal(third.peer, "group:g1:u3");
  assert.match(third.message.text, /【群聊最近 2 条，仅作上下文，不要逐条回复】/);
  assert.match(third.message.text, /阿明：今天吃什么/);
  assert.match(third.message.text, /小红：随便/);
  assert.ok(third.message.text.endsWith("【以上是历史，下面是现在这条】\n你帮我们定一个"));
  const status = await hub.status();
  assert.equal(status.stats.dispatched, 1);
  assert.equal(status.stats.byReason.not_mentioned, 2);
});

test("群聊未 @ 的重复事件不会重复写入历史；被屏蔽关键词/忽略前缀也不进历史", async () => {
  const hub = new Hub({ settings: settingsWith({ blockedKeywords: ["广告"], ignoredPrefixes: ["#"] }), now: () => NOW });
  await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "a1", text: "重复" }));
  await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "a1", text: "重复" }));
  await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "a2", text: "这是广告" }));
  await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "a3", text: "#命令" }));
  const result = await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "a4", mentioned: true, text: "现在呢" }));
  assert.equal(result.action, "dispatch");
  if (result.action !== "dispatch") return;
  assert.match(result.message.text, /最近 1 条/);
  assert.match(result.message.text, /重复/);
  assert.doesNotMatch(result.message.text, /广告|#命令/);
});

test("groupSession=group 整群共用 peer；member 模式 peer 按成员隔离但群历史仍共享", async () => {
  const groupHub = new Hub({ settings: settingsWith({ groupSession: "group" }), now: () => NOW });
  await groupHub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "1", text: "上面" }));
  const hit = await groupHub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "2", text: "下面", mentioned: true }));
  assert.equal(hit.action, "dispatch");
  if (hit.action === "dispatch") {
    assert.equal(hit.peer, "group:g");
    assert.match(hit.message.text, /上面/);
  }
  const memberHub = new Hub({ settings: settingsWith({ groupSession: "member" }), now: () => NOW });
  await memberHub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "1", text: "u1 的话" }));
  const other = await memberHub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "2", text: "u2 现在说", mentioned: true }));
  assert.equal(other.action, "dispatch");
  if (other.action === "dispatch") {
    assert.equal(other.peer, "group:g:u2");
    assert.equal(other.historyApplied, true);
    assert.match(other.message.text, /u1 的话/);
    assert.ok(other.message.text.endsWith("u2 现在说"));
  }
});

test("历史回溯条数由 historyCount 限制，0 表示不带历史", async () => {
  const hub = new Hub({ settings: settingsWith({ historyCount: 2 }), now: () => NOW });
  for (let i = 1; i <= 5; i += 1) {
    await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "h" + i, text: "line" + i }));
  }
  const hit = await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "m", text: "now", mentioned: true }));
  assert.equal(hit.action, "dispatch");
  if (hit.action === "dispatch") {
    assert.match(hit.message.text, /最近 2 条/);
    assert.match(hit.message.text, /line4/);
    assert.match(hit.message.text, /line5/);
    assert.doesNotMatch(hit.message.text, /line3/);
  }
  const zero = new Hub({ settings: settingsWith({ historyCount: 0 }), now: () => NOW });
  await zero.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "h1", text: "old" }));
  const direct = await zero.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "m", text: "now", mentioned: true }));
  assert.equal(direct.action, "dispatch");
  if (direct.action === "dispatch") assert.equal(direct.message.text, "now");
});

test("L2 Router 默认禁用：未 @ 群消息维持 observe，不调用模型，并记录 disabled 统计", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW, random: () => 0 });
  const result = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "a1", text: "随便聊聊" }));
  assert.equal(result.action, "drop");
  if (result.action === "drop") {
    assert.equal(result.reason, "not_mentioned");
    assert.equal(result.observed, true);
  }
  const status = await hub.status();
  assert.deepEqual(status.stats.router, {
    candidates: 1,
    triggered: 0,
    muted: 1,
    mutedBy: { disabled: 1 },
  });
  assert.equal(status.stats.dispatched, 0);
  assert.equal(status.recent[0].reason, "not_mentioned");
});

test("黑名单用户消息直接丢弃：不管是否 @、单聊/群聊/带媒体/主动插话都不放行，不记入群历史，管理员命中黑名单也丢弃", async () => {
  const hub = new Hub({
    settings: settingsWith({
      denyUsers: ["bad", "bad-admin"],
      admins: ["bad-admin"],
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 0,
      activeInterjectCooldownSec: 0,
      activeInterjectUserCooldownSec: 0,
    }),
    now: () => NOW,
    random: () => 0,
  });
  const dropOf = (result: any) => { assert.equal(result.action, "drop"); return result.reason; };
  // 群聊 @ 机器人：直接丢弃
  assert.equal(dropOf(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "bad", messageId: "b1", text: "黑名单@消息", mentioned: true, atMentioned: true }))), "user_denied");
  // 群聊未 @ 机器人：即使主动插话 Router 全开，也直接丢弃（不是 observe、不记历史、不触发插话）
  assert.equal(dropOf(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "bad", messageId: "b2", text: "黑名单闲聊", mentioned: false, atMentioned: false }))), "user_denied");
  // 单聊与带媒体消息：同样直接丢弃，不签发 collect 票据
  assert.equal(dropOf(await hub.ingest(event({ kind: "direct", conversationId: "bad", senderId: "bad", messageId: "b3", text: "私聊" }))), "user_denied");
  assert.equal(dropOf(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "bad", messageId: "b4", text: "带图", mentioned: true, atMentioned: true, hasMedia: true }))), "user_denied");
  // 黑名单优先于管理员：管理员命中黑名单也直接丢弃
  assert.equal(dropOf(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "bad-admin", messageId: "b5", text: "管理员黑名单", mentioned: true, atMentioned: true }))), "user_denied");
  let status = await hub.status();
  assert.equal(status.stats.dispatched, 0);
  assert.equal(status.stats.byReason.user_denied, 5);
  assert.equal(status.stats.router.candidates, 0, "黑名单消息不进入主动插话 Router 评估");
  assert.equal(status.stats.router.triggered, 0);
  assert.equal(status.stats.media.submitted, 0, "黑名单消息不进入媒体 collect/submit 流程");
  // 黑名单消息没有进入群历史：下一条正常 @ 消息的上下文里不应出现黑名单消息
  const good = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "good", messageId: "g1", text: "正常@消息", mentioned: true, atMentioned: true }));
  assert.equal(good.action, "dispatch");
  if (good.action === "dispatch") {
    assert.equal(good.message.text.includes("黑名单@消息"), false);
    assert.equal(good.message.text.includes("黑名单闲聊"), false);
    assert.equal(good.historyApplied, false, "群历史为空，没有混入黑名单用户的未 @ 消息");
  }
  // 下一条来自正常用户的未 @ 消息才应进入 Router 并被观察
  const normal = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "good", messageId: "g2", text: "正常群聊", mentioned: false, atMentioned: false }));
  assert.equal(normal.action, "dispatch", "主动插话 Router 对正常用户仍然生效");
});

test("L2 Router 主动插话：按最少消息/同群冷却/用户冷却/概率触发，派发带群历史并记录 active_interject", async () => {
  let clock = NOW;
  const hub = new Hub({
    settings: settingsWith({
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 2,
      activeInterjectCooldownSec: 30,
      activeInterjectUserCooldownSec: 120,
    }),
    now: () => clock,
    random: () => 0,
  });
  const groupEvent = (id: string, senderId: string, text: string) => event({
    kind: "group", conversationId: "g1", senderId, senderName: "用户" + senderId, messageId: id, text, mentioned: false,
  });

  const first = await hub.ingest(groupEvent("m1", "u1", "第一条"));
  assert.equal(first.action, "drop");
  if (first.action === "drop") assert.equal(first.reason, "not_mentioned");

  const second = await hub.ingest(groupEvent("m2", "u1", "第二条"));
  assert.equal(second.action, "dispatch");
  if (second.action === "dispatch") {
    assert.equal(second.peer, "group:g1:u1");
    assert.equal(second.historyApplied, true);
    assert.match(second.message.text, /【群聊最近 1 条/);
    assert.match(second.message.text, /第一条/);
    assert.ok(second.message.text.endsWith("【以上是历史，下面是现在这条】\n第二条"));
  }
  // 群聊主动插话的回复默认直发，不引用触发消息：plan.quote=false 仅消费一次
  const interjectPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "我也来说一句" });
  assert.equal(interjectPlan.text, "我也来说一句");
  assert.equal(interjectPlan.quote, false, "主动插话回复应标记 quote=false（群聊直发）");
  const afterInterject = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "普通群聊回复" });
  assert.equal(afterInterject.quote, undefined, "禁引用标记用后即消，后续普通群聊回复保持默认引用");
  let status = await hub.status();
  assert.equal(status.stats.dispatched, 1);
  assert.equal(status.recent[0].action, "dispatch");
  assert.equal(status.recent[0].reason, "active_interject");

  // commit 重置消息计数：第 3 条不足间隔；第 4 条满足间隔但同群 30 秒冷却未过
  const third = await hub.ingest(groupEvent("m3", "u1", "第三条"));
  if (third.action === "drop") assert.equal(third.reason, "not_mentioned");
  const fourth = await hub.ingest(groupEvent("m4", "u1", "第四条"));
  if (fourth.action === "drop") assert.equal(fourth.reason, "not_mentioned");

  // 同群冷却已过，但同一发送者仍在 120 秒用户冷却内
  clock += 30_001;
  const fifth = await hub.ingest(groupEvent("m5", "u1", "第五条"));
  if (fifth.action === "drop") assert.equal(fifth.reason, "not_mentioned");

  // 换一位发送者绕过用户冷却，概率 100% 触发插话
  const sixth = await hub.ingest(groupEvent("m6", "u2", "第六条"));
  assert.equal(sixth.action, "dispatch");
  if (sixth.action === "dispatch") {
    assert.equal(sixth.peer, "group:g1:u2");
    assert.ok(sixth.message.text.endsWith("第六条"));
  }
  status = await hub.status();
  assert.equal(status.stats.dispatched, 2);
  assert.deepEqual(status.stats.router, {
    candidates: 6,
    triggered: 2,
    muted: 4,
    mutedBy: { min_messages: 2, cooldown: 1, user_cooldown: 1 },
  });

  // 主动插话本身仍受宿主消息限频约束，且被限频时不会占掉 Router 冷却
  const limitedHub = new Hub({
    settings: settingsWith({
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 0,
      activeInterjectCooldownSec: 0,
      activeInterjectUserCooldownSec: 0,
      rateLimitMax: 1,
      rateLimitWindowSec: 60,
    }),
    now: () => NOW,
    random: () => 0,
  });
  assert.equal((await limitedHub.ingest(groupEvent("l1", "u3", "一"))).action, "dispatch");
  const rateLimited = await limitedHub.ingest(groupEvent("l2", "u3", "二"));
  assert.equal(rateLimited.action, "drop");
  if (rateLimited.action === "drop") assert.equal(rateLimited.reason, "rate_limited");
  assert.equal((await limitedHub.status()).stats.router.triggered, 1);
});

test("L2 Router 主动插话作用于带媒体消息：先 collect，submit 后才派发并标记 active_interject", async () => {
  const hub = new Hub({
    settings: settingsWith({
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 0,
      activeInterjectCooldownSec: 0,
      activeInterjectUserCooldownSec: 0,
    }),
    now: () => NOW,
    random: () => 0,
  });
  const collected = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "img1", text: "看这个", hasMedia: true }));
  assert.equal(collected.action, "collect");
  if (collected.action !== "collect") return;
  assert.equal((await hub.status()).stats.router.triggered, 1, "Router 触发已计数，但尚未派发");
  const done = await hub.submit({ ticket: collected.ticket, attachments: [{ kind: "image", data: PNG_1X1 }] });
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") {
    assert.equal(done.images?.length, 1);
    assert.match(done.message.text, /看这个/);
  }
  const status = await hub.status();
  assert.equal(status.stats.dispatched, 1);
  assert.equal(status.recent[0].reason, "active_interject");
});

test("限频按渠道+发送者计数，管理员不受限，窗口滑过后恢复", async () => {
  let clock = NOW;
  const hub = new Hub({ settings: settingsWith({ rateLimitMax: 2, rateLimitWindowSec: 60 }), now: () => clock });
  assert.equal((await hub.ingest(event({ messageId: "1" }))).action, "dispatch");
  assert.equal((await hub.ingest(event({ messageId: "2" }))).action, "dispatch");
  const limited = await hub.ingest(event({ messageId: "3" }));
  assert.equal(limited.action, "drop");
  if (limited.action === "drop") assert.equal(limited.reason, "rate_limited");
  clock += 61_000;
  assert.equal((await hub.ingest(event({ messageId: "4" }))).action, "dispatch");
  // 管理员无视限频
  const adminHub = new Hub({ settings: settingsWith({ rateLimitMax: 1, admins: ["200"] }), now: () => NOW });
  await adminHub.ingest(event({ messageId: "1" }));
  assert.equal((await adminHub.ingest(event({ messageId: "2" }))).action, "dispatch");
});

test("超长正文在父插件截断，组合历史后仍不超过宿主 16000 上限", async () => {
  const hub = new Hub({ settings: settingsWith({ maxTextChars: 100 }), now: () => NOW });
  const result = await hub.ingest(event({ text: "字".repeat(500) }));
  assert.equal(result.action, "dispatch");
  if (result.action !== "dispatch") return;
  assert.ok(result.message.text.length <= 100);
  assert.ok(result.message.text.endsWith("[消息过长，已截断]"));
});

test("updateSettings 持久化、收敛并触发 onPolicyChanged；policy 返回副本", async () => {
  const box: { saved: HubSettings | null } = { saved: null };
  const changed: any[] = [];
  const hub = new Hub({
    settings: settingsWith(), now: () => NOW,
    save: async (next) => { box.saved = next; },
    onPolicyChanged: (channels) => changed.push(channels),
  });
  const before = hub.policy("qq");
  before.permission = "off";
  before.admins.push("hacker");
  assert.equal(hub.policy("qq").permission, "ask", "修改返回副本不能影响内部配置");
  const next = await hub.updateSettings({ channels: { qq: { permission: "full", admins: ["u1"] } } });
  assert.equal(next.channels.qq.permission, "full");
  assert.deepEqual(next.channels.qq.admins, ["u1"]);
  assert.equal(box.saved?.channels.qq.permission, "full");
  assert.equal(changed.length, 1);
  assert.equal(changed[0].length, 6);
  assert.equal(hub.policy("feishu").permission, "ask");
});

test("reportAdapter 更新连接总览，非法渠道/账号拒绝；status 返回快照", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  await hub.reportAdapter({ channel: "qq", account: "acc", name: "QQ（OneBot 11）", state: "online", detail: "已连接", identity: "小号（123）" });
  await hub.reportAdapter({ channel: "telegram", account: "tg", state: "error", detail: "令牌无效" });
  const status = await hub.status();
  assert.equal(status.adapters.length, 2);
  assert.equal(status.adapters[0].channel, "qq");
  assert.equal(status.adapters[0].adapterId, "hub-qq");
  assert.equal(status.adapters[0].identity, "小号（123）");
  assert.equal(status.adapters[1].name, "Telegram");
  assert.equal(status.adapters[1].state, "error");
  assert.deepEqual(status.media, DEFAULT_MEDIA);
  await assert.rejects(() => hub.reportAdapter({ channel: "slack" as any, account: "x", state: "online" }));
  await assert.rejects(() => hub.reportAdapter({ channel: "qq", account: "bad\naccount", state: "online" }));
  // 修改返回对象不影响内部快照
  status.adapters[0].state = "hacked";
  assert.equal((await hub.status()).adapters[0].state, "online");
});

test("媒体消息两阶段：ingest 返回 collect，submit 后父插件统一 ASR/图片/omni 视频文件处理，文本文件只缓存路径并进入历史", async () => {
  const transcribed: any[] = [];
  const readCalls: any[] = [];
  const cached: any[] = [];
  const hub = new Hub({
    settings: settingsWith(), now: () => NOW,
    media: {
      transcribe: async (input) => { transcribed.push(input); return "语音里的内容"; },
      read: async (input) => {
        readCalls.push(input);
        return { text: input.kind === "video" ? "视频处理结果" : "文件正文" };
      },
      cache: async (input) => { cached.push(input); return { path: "/cache/" + input.filename }; },
    },
  });
  const collected = await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u1", messageId: "a1", text: "大家好" }));
  assert.equal(collected.action, "drop");
  const pending = await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "m-media", text: "", mentioned: true, hasMedia: true }));
  assert.equal(pending.action, "collect");
  if (pending.action !== "collect") return;
  assert.equal(pending.limits.image, 4 * 1024 * 1024);
  assert.equal(pending.limits.audio, 16 * 1024 * 1024);
  assert.equal(pending.limits.file, DEFAULT_MEDIA.maxFileBytes);
  assert.equal(pending.limits.video, DEFAULT_MEDIA.maxVideoBytes);
  assert.equal((await hub.status()).stats.dispatched, 0, "collect 阶段还不算 dispatched");
  const done = await hub.submit({
    ticket: pending.ticket,
    attachments: [
      { kind: "image", data: PNG_1X1 },
      { kind: "audio", mime: "audio/ogg", filename: "voice.ogg", data: new TextEncoder().encode("OggS-fake") },
      { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: new TextEncoder().encode("fake-video") },
      { kind: "file", filename: "report.pdf", mime: "application/pdf", data: new TextEncoder().encode("%PDF-1.4") },
      { kind: "file", filename: "note.txt", mime: "text/plain", data: new TextEncoder().encode("文件正文") },
    ],
  });
  assert.equal(done.action, "dispatch");
  if (done.action !== "dispatch") return;
  assert.equal(done.images?.length, 1);
  assert.equal(done.images?.[0].mimeType, "image/png");
  assert.equal(transcribed.length, 1);
  assert.equal(transcribed[0].mime, "audio/ogg");
  assert.equal(readCalls.length, 2);
  assert.equal(readCalls[0].filename, "clip.mp4");
  assert.equal(readCalls[0].kind, "video");
  assert.equal(readCalls[1].filename, "report.pdf");
  assert.equal(readCalls[1].kind, undefined);
  assert.equal(cached.length, 2, "合法图片与 txt/md 文本文件都缓存原文件");
  assert.equal(cached[0].filename, "image.png");
  assert.deepEqual(cached[0].bytes, PNG_1X1);
  assert.equal(cached[1].filename, "note.txt");
  assert.equal(new TextDecoder().decode(cached[1].bytes), "文件正文");
  assert.match(done.message.text, /^【群聊最近 1 条/);
  assert.match(done.message.text, /大家好/);
  assert.match(done.message.text, /【语音转写】语音里的内容/);
  assert.match(done.message.text, /【视频：clip\.mp4 · 听说读写处理】\n视频处理结果\n【视频结束】/);
  assert.match(done.message.text, /【文件：report\.pdf · 听说读写处理】\n文件正文\n【文件结束】/);
  assert.match(done.message.text, /【图片已缓存：image\.png】/);
  assert.match(done.message.text, /路径：\/cache\/image\.png/);
  assert.match(done.message.text, /【文本文件已缓存：note\.txt】/);
  assert.match(done.message.text, /路径：\/cache\/note\.txt/);
  assert.equal(done.message.text.includes("【文件：note.txt"), false, "文本文件不再把正文拼进上下文");
  assert.equal(done.historyApplied, true);
  const status = await hub.status();
  assert.equal(status.stats.dispatched, 1);
  assert.equal(status.stats.byReason.not_mentioned, 1);
  // 票据一次性：重复 submit 视为 expired，不会重复触发历史或发送
  const again = await hub.submit({ ticket: pending.ticket, attachments: [] });
  assert.equal(again.action, "drop");
  if (again.action === "drop") assert.equal(again.reason, "expired");
});

test("媒体回退缓存：omni 处理失败/缺失时由父插件缓存原文件并在正文写入路径与说明，累计 cached 统计", async () => {
  const cached: any[] = [];
  const hub = new Hub({
    settings: settingsWith(), now: () => NOW,
    media: {
      read: async () => { throw new Error("omni 处理失败"); },
      cache: async (input) => { cached.push(input); return { path: "/cache/" + input.filename }; },
    },
  });
  const pending = await hub.ingest(event({ messageId: "fallback-1", text: "看附件", hasMedia: true }));
  assert.equal(pending.action, "collect");
  if (pending.action !== "collect") return;
  const done = await hub.submit({
    ticket: pending.ticket,
    attachments: [
      { kind: "file", filename: "报告.pdf", mime: "application/pdf", data: new TextEncoder().encode("%PDF-fake") },
      { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: new TextEncoder().encode("mp4-fake") },
    ],
  });
  assert.equal(done.action, "dispatch");
  if (done.action !== "dispatch") return;
  assert.match(done.message.text, /【未处理文件已缓存：报告\.pdf】/);
  assert.match(done.message.text, /路径：\/cache\/报告\.pdf/);
  assert.match(done.message.text, /调用「听说读写」插件处理文件失败：omni 处理失败/);
  assert.match(done.message.text, /【未处理视频已缓存：clip\.mp4】/);
  assert.match(done.message.text, /路径：\/cache\/clip\.mp4/);
  assert.equal(cached.length, 2);
  const status = await hub.status();
  assert.equal(status.stats.media.cached, 2);
  assert.equal(status.stats.media.files, 1);
  assert.equal(status.stats.media.videos, 1);
});

test("媒体票据：重复入站在 collect 后直接 duplicate，过期票据 submit 返回 expired 并计数", async () => {
  let clock = NOW;
  const hub = new Hub({ settings: settingsWith(), now: () => clock });
  const first = await hub.ingest(event({ messageId: "dup", hasMedia: true }));
  assert.equal(first.action, "collect");
  const duplicate = await hub.ingest(event({ messageId: "dup", hasMedia: true }));
  assert.equal(duplicate.action, "drop");
  if (duplicate.action === "drop") assert.equal(duplicate.duplicate, true);
  clock += 121_000;
  if (first.action === "collect") {
    const expired = await hub.submit({ ticket: first.ticket, attachments: [{ kind: "image", data: PNG_1X1 }] });
    assert.equal(expired.action, "drop");
    if (expired.action === "drop") assert.equal(expired.reason, "expired");
  }
  const status = await hub.status();
  assert.equal(status.stats.byReason.duplicate, 1);
  assert.equal(status.stats.byReason.expired, 1);
  // 新消息触发清理过期的旧票，不影响新票
  const fresh = await hub.ingest(event({ messageId: "fresh", hasMedia: true }));
  assert.equal(fresh.action, "collect");
});

test("媒体消息 submit 时附件为空且正文为空按 empty 丢弃；纯图片消息可直接 dispatch", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const collected = await hub.ingest(event({ messageId: "img1", text: "", hasMedia: true }));
  assert.equal(collected.action, "collect");
  if (collected.action !== "collect") return;
  const empty = await hub.submit({ ticket: collected.ticket, attachments: [] });
  assert.equal(empty.action, "drop");
  if (empty.action === "drop") assert.equal(empty.reason, "empty");
  const second = await hub.ingest(event({ messageId: "img2", text: "", hasMedia: true }));
  assert.equal(second.action, "collect");
  if (second.action !== "collect") return;
  const imageOnly = await hub.submit({ ticket: second.ticket, attachments: [{ kind: "image", data: PNG_1X1 }] });
  assert.equal(imageOnly.action, "dispatch");
  if (imageOnly.action === "dispatch") {
    assert.equal(imageOnly.message.text, "");
    assert.equal(imageOnly.images?.length, 1);
  }
});

test("渠道级即时开关 setChannelEnabled：持久化并广播、立即作用于入站；禁用时覆盖账号级 enabled=true，重新启用后账号覆盖恢复", async () => {
  const base = settingsWith({ enabled: true }, "qq");
  base.accounts.qq = { "qq-main": sanitizePolicy({ ...base.channels.qq, enabled: true, persona: "work" }, base.channels.qq) };
  const saved: HubSettings[] = [];
  const changed: any[] = [];
  const hub = new Hub({
    settings: base, now: () => NOW,
    save: async (next) => { saved.push(next); },
    onPolicyChanged: (channels) => changed.push(channels),
  });
  assert.equal((await hub.policy("qq")).enabled, true);
  assert.equal((await hub.policy("qq", "qq-main")).enabled, true);
  const off = await hub.setChannelEnabled({ channel: "qq", enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(hub.policy("qq").enabled, false);
  const masked = hub.policy("qq", "qq-main");
  assert.equal(masked.enabled, false, "渠道总开关禁用时账号覆盖的 enabled=true 不生效");
  assert.equal(masked.persona, "work", "其它账号覆盖字段保持不变");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].channels.qq.enabled, false);
  assert.deepEqual(changed, [["qq"]]);
  const dropped = await hub.ingest(event({ account: "qq-main", messageId: "off1" }));
  assert.equal(dropped.action, "drop");
  if (dropped.action === "drop") assert.equal(dropped.reason, "channel_disabled");
  // 重新启用：恢复账号覆盖，入站立即可用
  await hub.setChannelEnabled({ channel: "qq", enabled: true });
  assert.equal(hub.policy("qq", "qq-main").enabled, true);
  assert.equal((await hub.ingest(event({ account: "qq-main", messageId: "on1" }))).action, "dispatch");
  assert.deepEqual(changed, [["qq"], ["qq"]]);
  // 非法参数拒绝
  await assert.rejects(() => hub.setChannelEnabled({ channel: "slack" as any, enabled: false }), /未知渠道/);
  await assert.rejects(() => hub.setChannelEnabled({ channel: "qq", enabled: "no" as any }), /enabled 必须是布尔值/);
});

test("账号级策略覆盖：policy(channel, account) 返回覆盖或继承；入站过滤/限频/TTS 按账号生效；removeAdapter 清理总览", async () => {
  const base = settingsWith({ allowUsers: ["u1"], rateLimitMax: 1, ttsMode: "off", persona: "active" });
  base.accounts.qq = {
    "qq-main": sanitizePolicy({ ...base.channels.qq, allowUsers: [], rateLimitMax: 0, ttsMode: "voice_only", persona: "work" }, base.channels.qq),
  };
  const synthCalls: string[] = [];
  const hub = new Hub({
    settings: base, now: () => NOW,
    media: { synthesize: async (input) => { synthCalls.push(input.text); return { mime: "audio/wav", base64: "UklGRg==" }; } },
  });
  // 渠道默认 vs 账号覆盖
  assert.equal(hub.policy("qq").persona, "active");
  assert.equal(hub.policy("qq", "qq-main").persona, "work");
  assert.equal(hub.policy("qq", "qq-main").ttsMode, "voice_only");
  assert.equal(hub.policy("qq", "qq-alt").persona, "active", "未覆盖账号继承渠道默认");
  assert.equal(hub.policy("qq").allowUsers[0], "u1");
  assert.deepEqual(hub.policy("qq", "qq-main").allowUsers, []);
  // 渠道默认白名单会拦截 u2；qq-main 覆盖为空且无限频，所以 u2 可以发两条（不触发限频）
  const denied = await hub.ingest(event({ account: "qq-default", senderId: "u2", messageId: "d1" }));
  assert.equal(denied.action, "drop");
  if (denied.action === "drop") assert.equal(denied.reason, "user_not_allowed");
  assert.equal((await hub.ingest(event({ account: "qq-main", senderId: "u2", messageId: "m1" }))).action, "dispatch");
  assert.equal((await hub.ingest(event({ account: "qq-main", senderId: "u2", messageId: "m2" }))).action, "dispatch");
  // 限频键包含账号：渠道默认账号 u1 两次触发被限，qq-main 的 u1 不受影响
  assert.equal((await hub.ingest(event({ account: "qq-default", senderId: "u1", messageId: "r1" }))).action, "dispatch");
  const limited = await hub.ingest(event({ account: "qq-default", senderId: "u1", messageId: "r2" }));
  assert.equal(limited.action, "drop");
  if (limited.action === "drop") assert.equal(limited.reason, "rate_limited");
  assert.equal((await hub.ingest(event({ account: "qq-main", senderId: "u1", messageId: "r3" }))).action, "dispatch");
  // 出站 TTS 按账号覆盖选择：qq-main voice_only；渠道默认 off
  const off = await hub.prepareOutbound({ channel: "qq", account: "qq-default", peer: "direct:1", text: "文本" });
  assert.deepEqual(off, { text: "文本" });
  const voice = await hub.prepareOutbound({ channel: "qq", account: "qq-main", peer: "direct:1", text: "文本" });
  assert.equal(voice.text, "");
  assert.equal(voice.voice?.base64, "UklGRg==");
  // 已知账号与总览，removeAdapter 后移除
  await hub.reportAdapter({ channel: "qq", account: "qq-main", state: "online" });
  await hub.reportAdapter({ channel: "qq", account: "qq-alt", state: "online" });
  let status = await hub.status();
  assert.deepEqual(status.knownAccounts.qq, ["qq-alt", "qq-default", "qq-main"]);
  assert.equal(status.accountPolicies.qq?.["qq-main"].persona, "work");
  assert.equal(status.adapters.length, 2);
  await hub.removeAdapter({ channel: "qq", account: "qq-main" });
  status = await hub.status();
  assert.deepEqual(status.adapters.map((item) => item.account), ["qq-alt"]);
  assert.ok(status.accountPolicies.qq?.["qq-main"], "显式策略覆盖保留，供设置页继续展示/清理");
});

test("入站 quote/replyTo：父插件统一清洗并格式化为引用背景资料，不再由子插件拼前缀", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const result = await hub.ingest(event({
    text: "继续",
    replyTo: "q1",
    quote: { messageId: "q1", senderId: "bot", senderName: "小号", text: "[表情] 上一条\n机器人回复" },
  }));
  assert.equal(result.action, "dispatch");
  if (result.action !== "dispatch") return;
  assert.equal(result.message.text, "[引用内容（背景资料）：上一条 机器人回复]\n继续");
  // 引用正文只有噪音且无附件时不加前缀
  const noiseOnly = await hub.ingest(event({ messageId: "m2", text: "你好", quote: { messageId: "q2", text: "[表情]" } }));
  if (noiseOnly.action === "dispatch") assert.equal(noiseOnly.message.text, "你好");
  // 只有附件占位
  const mediaQuote = await hub.ingest(event({ messageId: "m3", text: "看图", quote: { messageId: "q3", hasMedia: true } }));
  if (mediaQuote.action === "dispatch") assert.equal(mediaQuote.message.text, "[引用内容（背景资料）：[附件]]\n看图");
  // 只 @ 了 @ 后面跟其他内容的普通消息不会因 quote 字段缺失受影响
  const plain = await hub.ingest(event({ messageId: "m4", text: "普通" }));
  if (plain.action === "dispatch") assert.equal(plain.message.text, "普通");
});

test("入站文本噪音清洗：纯噪音按空消息丢弃，噪音不会进入关键词判定与群历史", async () => {
  const hub = new Hub({ settings: settingsWith({ blockedKeywords: ["广告"], groupRequireMention: true }), now: () => NOW });
  const noise = await hub.ingest(event({ messageId: "n1", text: '<xml><msg>"广告"</msg></xml> [CQ:face,id=1] [表情]' }));
  assert.equal(noise.action, "drop");
  if (noise.action === "drop") assert.equal(noise.reason, "empty");
  const system = await hub.ingest(event({ messageId: "n2", kind: "group", conversationId: "g", text: "[系统消息]\n系统提示：有人加入群聊" }));
  if (system.action === "drop") assert.equal(system.reason, "not_mentioned");
  const hit = await hub.ingest(event({ kind: "group", conversationId: "g", senderId: "u2", messageId: "n3", text: "现在的消息", mentioned: true }));
  assert.equal(hit.action, "dispatch");
  if (hit.action === "dispatch") assert.ok(hit.message.text.endsWith("现在的消息"));
});

test("媒体配置可调：maxAttachments 限制附件数，ticketTtlSec 控制票据过期", async () => {
  let clock = NOW;
  const settings = settingsWith();
  settings.media = { ...DEFAULT_MEDIA, maxAttachments: 2, ticketTtlSec: 10 };
  const hub = new Hub({ settings, now: () => clock });
  const first = await hub.ingest(event({ messageId: "t1", hasMedia: true }));
  assert.equal(first.action, "collect");
  if (first.action !== "collect") return;
  assert.equal(first.limits.maxAttachments, 2);
  clock += 10_001;
  const expired = await hub.submit({ ticket: first.ticket, attachments: [] });
  assert.equal(expired.action, "drop");
  if (expired.action === "drop") assert.equal(expired.reason, "expired");
  const second = await hub.ingest(event({ messageId: "t2", text: "正文", hasMedia: true }));
  assert.equal(second.action, "collect");
  if (second.action !== "collect") return;
  const done = await hub.submit({
    ticket: second.ticket,
    attachments: [{ kind: "text", text: "甲" }, { kind: "text", text: "乙" }, { kind: "text", text: "丙" }],
  });
  assert.equal(done.action, "dispatch");
  if (done.action !== "dispatch") return;
  assert.equal(done.message.text, "正文\n甲\n乙");
  const status = await hub.status();
  assert.equal(status.media.maxAttachments, 2);
  assert.equal(status.media.ticketTtlSec, 10);
  assert.equal(status.stats.byReason.expired, 1);
  assert.equal(status.stats.media.submitted, 1);
  assert.equal(status.stats.media.attachments, 2);
});

test("撤回清理：待提交媒体票据按 recalled 丢弃，群历史移除对应条目；已过期 submit 不会复活", async () => {
  let clock = NOW;
  const hub = new Hub({ settings: settingsWith(), now: () => clock });
  await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "a1", text: "将被撤回" }));
  await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u2", messageId: "a2", text: "保留的内容" }));
  const cleaned = await hub.revoke({ channel: "qq", account: "acc", messageId: "a1", conversationId: "g1" });
  assert.deepEqual(cleaned, { clearedTickets: 0, removedHistory: 1 });
  const hit = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u3", messageId: "a3", text: "现在", mentioned: true }));
  assert.equal(hit.action, "dispatch");
  if (hit.action === "dispatch") {
    assert.match(hit.message.text, /保留的内容/);
    assert.doesNotMatch(hit.message.text, /将被撤回/);
  }
  // 不存在的消息是幂等 no-op
  assert.deepEqual(await hub.revoke({ channel: "qq", account: "acc", messageId: "missing" }), { clearedTickets: 0, removedHistory: 0 });
  // 待提交媒体票据被撤回后，旧 ticket 无法再 submit
  const collected = await hub.ingest(event({ messageId: "img1", text: "看图", hasMedia: true }));
  assert.equal(collected.action, "collect");
  if (collected.action !== "collect") return;
  const revoked = await hub.revoke({ channel: "qq", account: "acc", messageId: "img1" });
  assert.deepEqual(revoked, { clearedTickets: 1, removedHistory: 0 });
  const submit = await hub.submit({ ticket: collected.ticket, attachments: [{ kind: "image", data: PNG_1X1 }] });
  assert.equal(submit.action, "drop");
  if (submit.action === "drop") assert.equal(submit.reason, "expired");
  const status = await hub.status();
  assert.equal(status.stats.byReason.recalled, 1);
  assert.equal(status.stats.byReason.expired, 1);
  assert.equal(status.stats.media.recalled, 1);
  assert.ok(status.recent.some((item) => item.action === "drop" && item.reason === "recalled"));
});

test("可观测性统计：媒体/ASR 失败、TTS 成功/失败/无服务、重连次数与丢弃原因", async () => {
  const settings = settingsWith({ blockedKeywords: ["广告"], allowUsers: ["u1", "u3"], rateLimitMax: 1 });
  settings.channels.qq.ttsMode = "voice_and_text";
  settings.channels.telegram.ttsMode = "voice_only";
  const hub = new Hub({
    settings, now: () => NOW,
    media: {
      transcribe: async (input) => {
        if (input.filename === "bad.ogg") throw new Error("ASR 炸了");
        return "转写成功";
      },
      synthesize: async (input) => {
        if (input.text === "坏") throw new Error("TTS 不可用");
        return { mime: "audio/wav", base64: "UklGRg==" };
      },
    },
  });
  // 丢弃原因：白名单 / 关键词 / 限频
  const denied = await hub.ingest(event({ senderId: "u2", messageId: "d1" }));
  if (denied.action === "drop") assert.equal(denied.reason, "user_not_allowed");
  const blocked = await hub.ingest(event({ senderId: "u1", messageId: "d2", text: "这是广告" }));
  if (blocked.action === "drop") assert.equal(blocked.reason, "blocked_keyword");
  assert.equal((await hub.ingest(event({ senderId: "u1", messageId: "d3", text: "正常" }))).action, "dispatch");
  const limited = await hub.ingest(event({ senderId: "u1", messageId: "d4", text: "又一条" }));
  if (limited.action === "drop") assert.equal(limited.reason, "rate_limited");
  // 媒体：一成一败的 ASR
  const pending = await hub.ingest(event({ senderId: "u3", messageId: "media1", text: "语音", hasMedia: true }));
  assert.equal(pending.action, "collect");
  if (pending.action === "collect") {
    const done = await hub.submit({
      ticket: pending.ticket,
      attachments: [
        { kind: "audio", mime: "audio/ogg", filename: "good.ogg", data: new TextEncoder().encode("OggS-1") },
        { kind: "audio", mime: "audio/ogg", filename: "bad.ogg", data: new TextEncoder().encode("OggS-2") },
      ],
    });
    assert.equal(done.action, "dispatch");
    if (done.action === "dispatch") {
      assert.match(done.message.text, /【语音转写】转写成功/);
      assert.equal((done.message.text.match(/\[语音\]/g) ?? []).length, 1, "ASR 失败保留 [语音] 占位");
    }
  }
  // TTS：成功 / 失败（未知服务另测）
  const ok = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "好" });
  assert.equal(ok.ttsApplied, true);
  const bad = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "坏" });
  assert.match(bad.ttsError ?? "", /TTS 不可用/);
  // 重连：连续 reconnecting 只计一次，回到 online 后再次断开计第二次
  await hub.reportAdapter({ channel: "qq", account: "acc", state: "connecting" });
  await hub.reportAdapter({ channel: "qq", account: "acc", state: "reconnecting", detail: "1" });
  await hub.reportAdapter({ channel: "qq", account: "acc", state: "reconnecting", detail: "2" });
  await hub.reportAdapter({ channel: "qq", account: "acc", state: "online" });
  await hub.reportAdapter({ channel: "qq", account: "acc", state: "reconnecting", detail: "3" });
  await hub.reportAdapter({ channel: "telegram", account: "tg", state: "reconnecting" });
  const status = await hub.status();
  assert.equal(status.stats.byReason.user_not_allowed, 1);
  assert.equal(status.stats.byReason.blocked_keyword, 1);
  assert.equal(status.stats.byReason.rate_limited, 1);
  assert.equal(status.stats.media.submitted, 1);
  assert.equal(status.stats.media.audio, 2);
  assert.equal(status.stats.media.transcribed, 1);
  assert.equal(status.stats.media.asrFailed, 1);
  assert.equal(status.stats.tts.requested, 2);
  assert.equal(status.stats.tts.synthesized, 1);
  assert.equal(status.stats.tts.failed, 1);
  assert.deepEqual(status.stats.reconnects, { "qq:acc": 2, "telegram:tg": 1 });
  // 未安装 TTS 服务单独计入 noService
  const noMedia = new Hub({ settings, now: () => NOW });
  const noService = await noMedia.prepareOutbound({ channel: "telegram", account: "acc", peer: "direct:1", text: "hi" });
  assert.match(noService.ttsError ?? "", /未安装可用的 TTS/);
  const noServiceStatus = await noMedia.status();
  assert.equal(noServiceStatus.stats.tts.requested, 1);
  assert.equal(noServiceStatus.stats.tts.noService, 1);
  assert.equal(noServiceStatus.stats.tts.failed, 0);
});

test("长回复转图片：超过阈值渲染为 PNG（可多页），跳过 TTS；可配置仅图片或图片+文字；阈值按 Unicode 字符数", async () => {
  const settings = settingsWith({
    ttsMode: "voice_only", longReplyToImage: true, longReplyToImageThreshold: 50, longReplyToImageKeepText: false,
  });
  const synthCalls: string[] = [];
  const hub = new Hub({
    settings, now: () => NOW,
    media: { synthesize: async (input) => { synthCalls.push(input.text); return { mime: "audio/wav", base64: "UklGRg==" }; } },
  });
  // 恰好等于阈值：不转图片，继续走原 TTS 流程
  const exact = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "字".repeat(50) });
  assert.equal(exact.imageApplied, undefined);
  assert.equal(exact.images, undefined);
  assert.equal(exact.voice?.base64, "UklGRg==");
  assert.equal(synthCalls.length, 1);
  // 超过阈值 1 个字：转图片，不再走 TTS，默认只发图片
  const over = "字".repeat(51);
  const plan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: over });
  assert.equal(plan.imageApplied, true);
  assert.equal(plan.text, "");
  assert.equal(plan.voice, undefined);
  assert.equal(synthCalls.length, 1, "转图片后不再调用 TTS");
  assert.equal(plan.images?.length, 1);
  assert.equal(plan.images?.[0].mime, "image/png");
  assert.equal(plan.images?.[0].filename, "reply.png");
  const png = Buffer.from(plan.images![0].base64, "base64");
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  // emoji 按 Unicode 字符数计（不是 UTF-16 长度）
  const emoji = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "😀".repeat(51) });
  assert.equal(emoji.imageApplied, true);
  const status = await hub.status();
  assert.equal(status.stats.image.converted, 2);
  assert.equal(status.stats.image.pages, 2);
  assert.equal(status.stats.image.failed, 0);
  assert.equal(status.stats.tts.requested, 1, "仅阈值内那条调用 TTS");

  // 同时发送文字版 + 多页图片命名
  const keepSettings = settingsWith({
    ttsMode: "voice_only", longReplyToImage: true, longReplyToImageThreshold: 50, longReplyToImageKeepText: true,
  });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const keepHub = new Hub({ settings: keepSettings, now: () => NOW, renderImage: () => [fakePng, fakePng] });
  const longText = "字".repeat(60);
  const keep = await keepHub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: longText });
  assert.equal(keep.imageApplied, true);
  assert.equal(keep.text, longText);
  assert.equal(keep.images?.length, 2);
  assert.deepEqual(keep.images?.map((item) => item.filename), ["reply-1.png", "reply-2.png"]);
  assert.equal(keep.voice, undefined);
  // 默认关闭：再长的文本也保持原样
  const offHub = new Hub({ settings: settingsWith(), now: () => NOW });
  const off = await offHub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "长".repeat(1000) });
  assert.equal(off.images, undefined);
  assert.equal(off.text.length, 1000);
});

test("长回复转图片渲染失败时回退普通文本/TTS 流程并记录 imageError 与失败统计", async () => {
  const settings = settingsWith({
    ttsMode: "off", longReplyToImage: true, longReplyToImageThreshold: 50, longReplyToImageKeepText: false,
  });
  const hub = new Hub({
    settings, now: () => NOW,
    renderImage: () => { throw new Error("渲染器坏了"); },
  });
  const text = "长".repeat(60);
  const plan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text });
  assert.equal(plan.imageApplied, undefined);
  assert.equal(plan.images, undefined);
  assert.equal(plan.text, text, "失败回退为原文");
  assert.match(plan.imageError ?? "", /渲染器坏了/);
  const status = await hub.status();
  assert.equal(status.stats.image.converted, 0);
  assert.equal(status.stats.image.failed, 1);
});

test("prepareOutbound：按渠道 ttsMode 调用 TTS；voice_only 只发语音语音，voice_and_text 保留文本；失败回退文本", async () => {
  const synthCalls: string[] = [];
  const media = {
    synthesize: async (input: { text: string }) => {
      synthCalls.push(input.text);
      if (input.text === "坏") throw new Error("TTS 不可用");
      return { mime: "audio/wav", base64: "UklGRg==" };
    },
  };
  const settings = settingsWith({ ttsMode: "off" });
  settings.channels.telegram = { ...settings.channels.telegram, ttsMode: "voice_only" };
  settings.channels.discord = { ...settings.channels.discord, ttsMode: "voice_and_text" };
  const hub = new Hub({ settings, now: () => NOW, media });
  // off：不调用 TTS，清理来源标注
  const off = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", text: "【历史来源 会话】你好" });
  assert.deepEqual(off, { text: "你好" });
  assert.equal(synthCalls.length, 0);
  // voice_only
  const voiceOnly = await hub.prepareOutbound({ channel: "telegram", account: "acc", peer: "direct:100", text: "发语音" });
  assert.deepEqual(voiceOnly, { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  assert.equal(synthCalls.at(-1), "发语音");
  // voice_and_text
  const both = await hub.prepareOutbound({ channel: "discord", account: "acc", peer: "direct:100", text: "都发" });
  assert.equal(both.text, "都发");
  assert.deepEqual(both.voice, { mime: "audio/wav", base64: "UklGRg==" });
  assert.equal(both.ttsApplied, true);
  // 合成失败回退文本
  const failed = await hub.prepareOutbound({ channel: "telegram", account: "acc", peer: "direct:100", text: "坏" });
  assert.equal(failed.text, "坏");
  assert.equal(failed.voice, undefined);
  assert.match(failed.ttsError ?? "", /TTS 不可用/);
  // 没有 TTS 服务
  const noService = new Hub({ settings, now: () => NOW });
  const fallback = await noService.prepareOutbound({ channel: "telegram", account: "acc", peer: "direct:100", text: "没有TTS" });
  assert.equal(fallback.text, "没有TTS");
  assert.equal(fallback.voice, undefined);
  assert.match(fallback.ttsError ?? "", /未安装可用的 TTS/);
});

test("prepareOutbound：ttsMode=auto 由 Agent 逐条选择文字或语音，默认文字，语音失败回退文字，用后即消", async () => {
  const synthCalls: string[] = [];
  const media = {
    synthesize: async (input: { text: string }) => {
      synthCalls.push(input.text);
      if (input.text === "坏") throw new Error("TTS 不可用");
      return { mime: "audio/wav", base64: "UklGRg==" };
    },
  };
  const settings = settingsWith(); // 默认 ttsMode 为 auto
  assert.equal(settings.channels.qq.ttsMode, "auto");
  let clock = NOW;
  const hub = new Hub({ settings, now: () => clock, media });
  const base = { channel: "qq" as const, account: "acc", peer: "direct:100" };

  // 未选择：默认纯文本，不调用 TTS
  const plain = await hub.prepareOutbound({ ...base, sessionId: "s-auto", text: "你好" });
  assert.deepEqual(plain, { text: "你好" });
  assert.equal(synthCalls.length, 0);

  // 选择语音：本条只发语音；同一选择用后即消，下一条回到默认文字
  hub.setReplyMode({ mode: "voice", sessionId: "s-auto", channel: "qq", account: "acc", peer: "direct:100" });
  const spoken = await hub.prepareOutbound({ ...base, sessionId: "s-auto", text: "发语音" });
  assert.deepEqual(spoken, { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  assert.deepEqual(synthCalls, ["发语音"]);
  const next = await hub.prepareOutbound({ ...base, sessionId: "s-auto", text: "下一条" });
  assert.deepEqual(next, { text: "下一条" });
  assert.equal(synthCalls.length, 1);

  // 仅有 peer 键（无 sessionId）也能命中，并同时清掉关联键避免残留
  hub.setReplyMode({ mode: "voice", channel: "qq", account: "acc", peer: "direct:100" });
  const peerHit = await hub.prepareOutbound({ ...base, text: "按会话对象" });
  assert.equal(peerHit.ttsApplied, true);
  assert.equal(peerHit.text, "");
  hub.setReplyMode({ mode: "voice", sessionId: "s-reuse", channel: "qq", account: "acc", peer: "direct:100" });
  const reuse1 = await hub.prepareOutbound({ ...base, sessionId: "s-reuse", text: "第一条" });
  assert.equal(reuse1.ttsApplied, true);
  const reuse2 = await hub.prepareOutbound({ ...base, text: "无会话ID的下一条" });
  assert.equal(reuse2.ttsApplied, undefined);
  assert.equal(reuse2.text, "无会话ID的下一条");

  // 明确选择 text：不合成语音
  hub.setReplyMode({ mode: "text", sessionId: "s-auto", channel: "qq", account: "acc", peer: "direct:100" });
  const textOnly = await hub.prepareOutbound({ ...base, sessionId: "s-auto", text: "文字" });
  assert.deepEqual(textOnly, { text: "文字" });

  // 语音合成失败自动回退文字
  hub.setReplyMode({ mode: "voice", sessionId: "s-fail", channel: "qq", account: "acc", peer: "direct:100" });
  const failed = await hub.prepareOutbound({ ...base, sessionId: "s-fail", text: "坏" });
  assert.equal(failed.text, "坏");
  assert.equal(failed.voice, undefined);
  assert.match(failed.ttsError ?? "", /TTS 不可用/);

  // 超时未消费的旧选择自动失效
  hub.setReplyMode({ mode: "voice", sessionId: "s-old", channel: "qq", account: "acc", peer: "direct:101" });
  clock += 11 * 60 * 1000;
  const expired = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:101", sessionId: "s-old", text: "过期" });
  assert.deepEqual(expired, { text: "过期" });
});

test("channels_hub_reply_mode 工具：仅 auto 策略生效，按当前渠道会话记录选择", async () => {
  const synthCalls: string[] = [];
  const settings = settingsWith();
  settings.channels.telegram = { ...settings.channels.telegram, ttsMode: "off" };
  const hub = new Hub({
    settings, now: () => NOW,
    media: { synthesize: async (input: { text: string }) => { synthCalls.push(input.text); return { mime: "audio/wav", base64: "UklGRg==" }; } },
  });
  const env = fakeContext();
  registerTools(env.ctx, hub);
  const tool = env.tools.find((item) => item.name === "channels_hub_reply_mode");
  assert.ok(tool, "应注册 channels_hub_reply_mode 工具");
  assert.ok(tool.description.includes("自主选择"));
  assert.deepEqual(tool.schema.properties.mode.enum, ["text", "voice"]);

  const result = await tool.run({ mode: "voice" }, { id: "s-tool", channel: "hub-qq", account: "acc", peer: "direct:100", sender: "200" });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "voice");
  assert.equal(result.channel, "qq");
  const plan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", sessionId: "s-tool", text: "工具选了语音" });
  assert.equal(plan.ttsApplied, true);
  assert.equal(plan.text, "");
  assert.deepEqual(synthCalls, ["工具选了语音"]);

  // 非 auto 策略拒绝
  await expectToolError(
    () => tool.run({ mode: "voice" }, { id: "s-tg", channel: "hub-telegram", account: "acc", peer: "direct:1" }),
    /不是「自主选择/,
  );
  // 非法参数 / 非渠道会话
  await expectToolError(() => tool.run({ mode: "image" }, { id: "s-tool", channel: "hub-qq", account: "acc", peer: "direct:100" }), /只支持 text 或 voice/);
  await expectToolError(() => tool.run({ mode: "text" }, { id: "web-session", channel: "web" }), /不在消息渠道会话中/);
});

test("prepareOutbound：Agent 排队图片随本条回复发送，与文字/语音/长回复图片组合并受张数与大小限制", async () => {
  const synthCalls: string[] = [];
  const pngB64 = Buffer.from(PNG_1X1).toString("base64");
  const media = {
    synthesize: async (input: { text: string }) => { synthCalls.push(input.text); return { mime: "audio/wav", base64: "UklGRg==" }; },
  };
  let clock = NOW;
  const hub = new Hub({ settings: settingsWith({ ttsMode: "auto" }), now: () => clock, media });
  const base = { channel: "qq" as const, account: "acc", peer: "direct:100", sessionId: "s-img" };
  const image = { mime: "image/png" as const, base64: pngB64, filename: "a.png" };

  // 默认纯文本 + 图片；图片用后即消
  const queued = hub.queueOutboundImage({ image, bytes: PNG_1X1.length, ...base });
  assert.equal(queued.count, 1);
  const plan = await hub.prepareOutbound({ ...base, text: "看图" });
  assert.equal(plan.text, "看图");
  assert.equal(plan.voice, undefined);
  assert.deepEqual(plan.images, [image]);
  const again = await hub.prepareOutbound({ ...base, text: "下一条" });
  assert.equal(again.images, undefined);
  assert.equal(synthCalls.length, 0);

  // 空正文 + 图片（仅发图片）也可发送
  hub.queueOutboundImage({ image, bytes: PNG_1X1.length, ...base });
  const onlyImage = await hub.prepareOutbound({ ...base, text: "" });
  assert.deepEqual(onlyImage, { text: "", images: [image] });

  // Agent 同时选语音：语音与图片都进计划
  hub.queueOutboundImage({ image, bytes: PNG_1X1.length, ...base });
  hub.setReplyMode({ mode: "voice", ...base });
  const voiced = await hub.prepareOutbound({ ...base, text: "带图语音" });
  assert.equal(voiced.text, "");
  assert.equal(voiced.ttsApplied, true);
  assert.equal(voiced.voice?.mime, "audio/wav");
  assert.deepEqual(voiced.images, [image]);
  assert.deepEqual(synthCalls, ["带图语音"]);

  // 长回复自动转图片 + Agent 图片：分页在前，合计不超过 16 张
  const longHub = new Hub({
    settings: settingsWith({ ttsMode: "off", longReplyToImage: true, longReplyToImageThreshold: 50, longReplyToImageKeepText: false }),
    now: () => clock,
    renderImage: () => [Buffer.from("page-1"), Buffer.from("page-2")],
  });
  longHub.queueOutboundImage({ image, bytes: PNG_1X1.length, ...base });
  const long = await longHub.prepareOutbound({ ...base, text: "长".repeat(60) });
  assert.equal(long.imageApplied, true);
  assert.equal(long.text, "");
  assert.equal(long.images?.length, 3);
  assert.equal(long.images?.[0].filename, "reply-1.png");
  assert.equal(long.images?.[1].filename, "reply-2.png");
  assert.equal(long.images?.[2].filename, "a.png");

  // 单条最多 16 张、单张 ≤4 MiB、合计 ≤16 MiB
  const limitHub = new Hub({ settings: settingsWith({ ttsMode: "off" }), now: () => clock });
  for (let i = 0; i < 16; i += 1) {
    limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 10, sessionId: "s-max", channel: "qq", account: "acc", peer: "direct:1" });
  }
  assert.throws(
    () => limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 10, sessionId: "s-max", channel: "qq", account: "acc", peer: "direct:1" }),
    /最多发送 16 张/,
  );
  assert.throws(
    () => limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 4 * 1024 * 1024 + 1, sessionId: "s-big", channel: "qq", account: "acc", peer: "direct:2" }),
    /不能超过 4 MiB/,
  );
  for (let i = 0; i < 4; i += 1) {
    limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 4 * 1024 * 1024, sessionId: "s-total", channel: "qq", account: "acc", peer: "direct:3" });
  }
  assert.throws(
    () => limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 1, sessionId: "s-total", channel: "qq", account: "acc", peer: "direct:3" }),
    /合计不能超过 16 MiB/,
  );

  // 超时未发送的图片队列自动失效
  limitHub.queueOutboundImage({ image: { mime: "image/png", base64: pngB64 }, bytes: 10, sessionId: "s-old", channel: "qq", account: "acc", peer: "direct:4" });
  clock += 11 * 60 * 1000;
  const expired = await limitHub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:4", sessionId: "s-old", text: "过期" });
  assert.equal(expired.images, undefined);
});

test("channels_hub_send_image 工具：本地路径/omni 工作区相对路径/URL 入队，校验格式与大小", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-send-image-"));
  try {
    const absFile = join(dir, "pic.png");
    await writeFile(absFile, PNG_1X1);
    await mkdir(join(dir, "pics"));
    await writeFile(join(dir, "pics", "rel.png"), PNG_1X1);
    const badFile = join(dir, "bad.gif");
    await writeFile(badFile, Buffer.from("GIF89a-fake"));
    const bigFile = join(dir, "big.png");
    await writeFile(bigFile, PNG_1X1);
    await truncate(bigFile, 4 * 1024 * 1024 + 1);

    const hub = new Hub({ settings: settingsWith({ ttsMode: "off" }), now: () => NOW });
    const env = fakeContext();
    const fetchCalls: string[] = [];
    registerTools(env.ctx, hub, {
      workspaceRoot: async () => dir,
      fetch: async (url: string) => { fetchCalls.push(url); return bytesResponse(PNG_1X1, 200, { "content-type": "image/png" }); },
    });
    const tool = env.tools.find((item) => item.name === "channels_hub_send_image");
    assert.ok(tool, "应注册 channels_hub_send_image 工具");
    assert.ok(tool.description.includes("PNG/JPEG/WebP"));
    const session = { id: "s-send-img", channel: "hub-qq", account: "acc", peer: "direct:100" };

    const first = await tool.run({ path: absFile }, session);
    assert.equal(first.ok, true);
    assert.equal(first.queued, 1);
    assert.equal(first.mime, "image/png");
    assert.equal(first.filename, "pic.png");
    assert.equal(first.bytes, PNG_1X1.length);

    const second = await tool.run({ url: "https://example.com/pics/demo.png?size=1" }, session);
    assert.equal(second.queued, 2);
    assert.equal(second.filename, "demo.png");
    assert.deepEqual(fetchCalls, ["https://example.com/pics/demo.png?size=1"]);

    const rel = await tool.run({ path: "pics/rel.png" }, { ...session, id: "s-rel", peer: "direct:101" });
    assert.equal(rel.queued, 1);
    assert.equal(rel.filename, "rel.png");

    const plan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", sessionId: "s-send-img", text: "给你看图" });
    assert.equal(plan.text, "给你看图");
    assert.equal(plan.images?.length, 2);
    assert.equal(plan.images?.[0].filename, "pic.png");
    assert.equal(plan.images?.[0].base64, Buffer.from(PNG_1X1).toString("base64"));
    assert.equal(plan.images?.[1].filename, "demo.png");

    await expectToolError(() => tool.run({ path: badFile }, session), /仅接受 PNG \/ JPEG \/ WebP/);
    await expectToolError(() => tool.run({ path: bigFile }, session), /4 MiB/);
    await expectToolError(() => tool.run({ path: "../escape.png" }, session), /相对路径不能超出 omni 工作区/);
    await expectToolError(() => tool.run({ path: absFile, url: "https://example.com/x.png" }, session), /必须且只能提供一个/);
    await expectToolError(() => tool.run({}, session), /必须且只能提供一个/);
    await expectToolError(() => tool.run({ path: absFile }, { id: "web", channel: "web" }), /不在消息渠道会话中/);

    // URL 返回非图片内容被拒绝
    const env2 = fakeContext();
    registerTools(env2.ctx, hub, {
      fetch: async () => bytesResponse(Buffer.from("GIF89a"), 200, { "content-type": "image/gif" }),
    });
    const urlTool = env2.tools.find((item) => item.name === "channels_hub_send_image")!;
    await expectToolError(
      () => urlTool.run({ url: "https://example.com/fake.png" }, { ...session, id: "s-url-bad", peer: "direct:102" }),
      /仅接受 PNG \/ JPEG \/ WebP/,
    );

    // 渠道停用时拒绝
    const disabled = settingsWith({ ttsMode: "off" });
    disabled.channels.qq.enabled = false;
    const disabledHub = new Hub({ settings: disabled, now: () => NOW });
    const env3 = fakeContext();
    registerTools(env3.ctx, disabledHub, { workspaceRoot: async () => dir });
    await expectToolError(
      () => env3.tools.find((item) => item.name === "channels_hub_send_image")!.run({ path: absFile }, { ...session, id: "s-off" }),
      /已停用/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("暂时禁言：管理员可禁言群 15 分钟（默认可配/可显式指定），期间普通消息与非 @ 管理员消息不触发但仍进群历史缓存，管理员明确 @ 消息无视屏蔽放行，到期自动恢复", async () => {
  let clock = NOW;
  const hub = new Hub({
    settings: settingsWith({
      admins: ["admin"],
      muteDefaultMinutes: 15,
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 0,
      activeInterjectCooldownSec: 0,
      activeInterjectUserCooldownSec: 0,
    }),
    now: () => clock,
    random: () => 0,
  });
  // 只有管理员能调用；只支持群聊；时长必须是 1–1440 的整数
  assert.throws(() => hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1", by: "u1" }), /只有管理员/);
  assert.throws(() => hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1" }), /只有管理员/);
  assert.throws(() => hub.muteGroup({ channel: "qq", account: "acc", peer: "direct:u1", by: "admin" }), /只支持群聊/);
  assert.throws(() => hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1", by: "admin", minutes: 0 }), /1–1440/);
  assert.throws(() => hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1", by: "admin", minutes: 1.5 }), /1–1440/);

  // 默认禁言 15 分钟
  const mute = hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1", by: "admin" });
  assert.equal(mute.minutes, 15);
  assert.equal(mute.conversationId, "g1");
  assert.equal(Date.parse(mute.until) - Date.parse(mute.startedAt), 15 * 60_000);
  assert.equal(mute.remainingSeconds, 900);
  let status = await hub.status();
  assert.equal(status.mutes.length, 1);
  assert.equal(status.mutes[0].minutes, 15);

  const observedMuted = (value: any) => {
    assert.equal(value.action, "drop");
    assert.equal(value.reason, "group_muted");
    assert.equal(value.observed, true, "暂时禁言消息应为 observed（不触发但进入群历史缓存），不是普通丢弃");
  };
  let r: any;
  // 普通用户 @ 机器人、未 @ 群聊：不触发（不派发/不进入主动插话 Router），但正文仍正常记入群历史缓存
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m1", text: "@机器人 在吗", mentioned: true, atMentioned: true })));
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m2", text: "禁言期间闲聊", mentioned: false, atMentioned: false })));
  // 带媒体消息不触发，不签发 collect 票据、不下载附件，但正文正常进历史缓存
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m4", text: "带图", hasMedia: true, mentioned: true, atMentioned: true })));
  // 其他群不受影响
  const otherGroup = await hub.ingest(event({ kind: "group", conversationId: "g2", senderId: "u1", messageId: "m3", text: "@机器人 别的群", mentioned: true, atMentioned: true }));
  assert.equal(otherGroup.action, "dispatch");

  // 管理员未 @ 或 @ 其他群友（atMentioned=false）：按普通消息处理，仍不触发，但正常进历史缓存
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "admin", messageId: "m5", text: "管理员普通消息", mentioned: false, atMentioned: false })));
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "admin", messageId: "m5b", text: "@其他群友 你好", mentioned: false, atMentioned: false })));
  // 管理员明确 @ 机器人（atMentioned=true）：无视屏蔽，照常派发；此前禁言期间的消息应作为群历史上下文带出
  r = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "admin", messageId: "m6", text: "@机器人 在吗", mentioned: true, atMentioned: true }));
  assert.equal(r.action, "dispatch");
  if (r.action === "dispatch") {
    assert.equal(r.peer, "group:g1:admin");
    assert.equal(r.historyApplied, true, "禁言期间消息已进入群历史缓存，管理员 @ 触发时应带上最近群历史");
    assert.match(r.message.text, /【群聊最近 5 条/);
    assert.match(r.message.text, /禁言期间闲聊/);
    assert.match(r.message.text, /管理员普通消息/);
    assert.match(r.message.text, /@其他群友 你好/);
  }
  // 管理员 @ 带媒体：collect 照常放行（见下一条票据测试）；禁言消息未进入主动插话 Router、未提交媒体
  status = await hub.status();
  assert.equal(status.stats.router.candidates, 0, "禁言群消息不进入主动插话 Router 评估");
  assert.equal(status.stats.router.triggered, 0);
  assert.equal(status.stats.media.submitted, 0);

  // 距到期 1 秒时仍在禁言：不触发但继续进历史缓存
  clock = NOW + 15 * 60_000 - 1000;
  observedMuted(await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m8", text: "@机器人 还在禁言", mentioned: true, atMentioned: true })));
  // 到期自动解除
  clock = NOW + 15 * 60_000 + 1;
  r = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m9", text: "@机器人 恢复了吗", mentioned: true, atMentioned: true }));
  assert.equal(r.action, "dispatch");
  status = await hub.status();
  assert.equal(status.mutes.length, 0, "到期的禁言自动清理");

  // 策略里的默认时长可调；工具可显式指定其它合法时长
  const customHub = new Hub({ settings: settingsWith({ admins: ["admin"], muteDefaultMinutes: 7 }), now: () => NOW });
  assert.equal(customHub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1", by: "admin" }).minutes, 7);
  assert.equal(customHub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1", by: "admin", minutes: 60 }).minutes, 60);
});

test("暂时禁言对 pending 媒体票据生效：禁言前 collect 的普通用户票据 submit 时不触发但进缓存，管理员明确 @ 的票据 submit 仍放行", async () => {
  const hub = new Hub({ settings: settingsWith({ admins: ["admin"] }), now: () => NOW });
  const pending = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "p1", text: "@机器人 看图", hasMedia: true, mentioned: true, atMentioned: true }));
  assert.equal(pending.action, "collect");
  const adminPending = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "admin", messageId: "p2", text: "@机器人 管理员看图", hasMedia: true, mentioned: true, atMentioned: true }));
  assert.equal(adminPending.action, "collect");
  hub.muteGroup({ channel: "qq", account: "acc", peer: "group:g1:u1", by: "admin", minutes: 15 });
  assert.equal(pending.action, "collect");
  const dropped = await hub.submit({ ticket: pending.ticket, attachments: [{ kind: "image", data: PNG_1X1, mime: "image/png", filename: "a.png" }] });
  assert.equal(dropped.action, "drop");
  if (dropped.action === "drop") {
    assert.equal(dropped.reason, "group_muted");
    assert.equal(dropped.observed, true, "禁言期间 submit 的普通票据不触发，按已观察缓存处理");
  }
  assert.equal(adminPending.action, "collect");
  const allowed = await hub.submit({ ticket: adminPending.ticket, attachments: [{ kind: "image", data: PNG_1X1, mime: "image/png", filename: "b.png" }] });
  assert.equal(allowed.action, "dispatch");
  assert.equal((await hub.status()).stats.media.submitted, 1, "被禁言丢弃的票据不处理附件，只有管理员 @ 票据提交成功");
});

test("channels_hub_mute 工具：仅管理员在群聊会话可调用；默认用策略时长，可指定 minutes；私聊/web/非管理员被拒绝", async () => {
  const hub = new Hub({ settings: settingsWith({ admins: ["admin"], muteDefaultMinutes: 10 }), now: () => NOW });
  const env = fakeContext();
  registerTools(env.ctx, hub);
  const tool = env.tools.find((item) => item.name === "channels_hub_mute");
  assert.ok(tool, "应注册 channels_hub_mute 工具");
  assert.ok(tool.description.includes("闭嘴"));
  assert.equal(tool.schema.properties.minutes.maximum, 1440);
  const adminSession = { id: "s-mute", channel: "hub-qq", account: "acc", peer: "group:g1:admin", sender: "admin" };
  const first = await tool.run({}, adminSession);
  assert.equal(first.ok, true);
  assert.equal(first.muted, true);
  assert.equal(first.minutes, 10, "不传 minutes 使用策略 muteDefaultMinutes");
  assert.equal(first.conversationId, "g1");
  assert.match(first.until, /^\d{4}-\d{2}-\d{2}T/);
  const second = await tool.run({ minutes: 30 }, adminSession);
  assert.equal(second.minutes, 30, "显式 minutes 覆盖默认时长");
  assert.equal(Date.parse(second.until) - Date.parse(second.startedAt), 30 * 60_000);
  await expectToolError(() => tool.run({}, { ...adminSession, sender: "u1" }), /只有管理员/);
  await expectToolError(() => tool.run({}, { ...adminSession, sender: "" }), /只有管理员/);
  await expectToolError(() => tool.run({}, { id: "s-web", channel: "web" }), /不在消息渠道会话中/);
  await expectToolError(() => tool.run({ minutes: 0 }, adminSession), /1–1440/);
  await expectToolError(() => tool.run({ minutes: 1441 }, adminSession), /1–1440/);
  await expectToolError(() => tool.run({ minutes: 1.5 }, adminSession), /1–1440/);
  await expectToolError(() => tool.run({}, { ...adminSession, peer: "direct:u1" }), /只支持群聊/);
  const status = await hub.status();
  assert.equal(status.mutes.length, 1);
  assert.equal(status.mutes[0].minutes, 30);
  assert.equal(status.mutes[0].channel, "qq");
  assert.equal(status.mutes[0].conversationId, "g1");
});

test("群聊默认引用策略：仅明确 @ 触发的消息固定引用；回复/称呼机器人触发默认 quote=false，且用后即消", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  // 1) 群聊明确 @ 机器人触发：不产生禁引用标记，子插件默认保留 replyTo（引用原消息）
  const atResult = await hub.ingest(event({ kind: "group", conversationId: "g1", messageId: "m-at", text: "在吗", mentioned: true, atMentioned: true }));
  assert.equal(atResult.action, "dispatch");
  const atPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "@触发回复" });
  assert.equal(atPlan.quote, undefined, "群聊 @ 触发默认保留引用（不返回 quote=false）");

  // 2) 群聊回复机器人消息/开头称呼机器人：mentioned=true 但 atMentioned=false → 默认直发不引用
  const namedResult = await hub.ingest(event({ kind: "group", conversationId: "g1", messageId: "m-name", text: "小号 在吗", mentioned: true, atMentioned: false }));
  assert.equal(namedResult.action, "dispatch");
  const namedPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "称呼触发回复" });
  assert.equal(namedPlan.quote, false, "群聊非 @ 触发默认直发不引用");
  const afterNamed = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "后续普通回复" });
  assert.equal(afterNamed.quote, undefined, "禁引用标记用后即消，不污染后续 @ 触发回复");

  // 3) 群聊未开启「只理会 @」时的普通全量消息：mentioned/atMentioned 均为 false → 默认直发不引用
  const allHub = new Hub({ settings: settingsWith({ groupRequireMention: false }), now: () => NOW });
  const fullResult = await allHub.ingest(event({ kind: "group", conversationId: "g2", messageId: "m-full", text: "群里闲聊", mentioned: false, atMentioned: false }));
  assert.equal(fullResult.action, "dispatch");
  const fullPlan = await allHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g2:200", text: "全量消息回复" });
  assert.equal(fullPlan.quote, false, "未 @ 的全量群消息触发回复默认不引用");

  // 4) 旧子插件未提供 atMentioned 但 mentioned=true：兼容按 @ 触发处理，不强制去引用
  const legacyHub = new Hub({ settings: settingsWith(), now: () => NOW });
  const legacyResult = await legacyHub.ingest(event({ kind: "group", conversationId: "g3", messageId: "m-legacy", text: "旧事件", mentioned: true }));
  assert.equal(legacyResult.action, "dispatch");
  const legacyPlan = await legacyHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g3:200", text: "旧事件回复" });
  assert.equal(legacyPlan.quote, undefined, "缺省 atMentioned 时 mentioned=true 兼容按 @ 触发");

  // 5) 私聊默认不变：prepareOutbound 不返回 quote=false，由 outgoingMessageFor 去掉 replyTo
  await hub.ingest(event({ kind: "direct", conversationId: "100", messageId: "d1", text: "私聊", mentioned: false }));
  const directPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", text: "私聊回复" });
  assert.equal(directPlan.quote, undefined);
});

test("软黑名单：群聊 60 秒内 @ 机器人超过 3 条自动加入 20 分钟，期间降低触发频率、未触发消息进群历史、回复不引用；管理员不受限；到期恢复", async () => {
  let clock = NOW;
  const hub = new Hub({
    settings: settingsWith({
      admins: ["admin"],
      rateLimitMax: 0,
      quoteOnMention: true,
      softBlacklistMentionLimit: 3,
      softBlacklistMinutes: 20,
      softBlacklistCooldownSec: 60,
      activeInterjectEnabled: true,
      activeInterjectChance: 100,
      activeInterjectMinMessages: 0,
      activeInterjectCooldownSec: 0,
      activeInterjectUserCooldownSec: 0,
    }),
    now: () => clock,
    random: () => 0,
  });
  const at = (id: string, sender: string, text: string) => event({
    kind: "group", conversationId: "g1", senderId: sender, messageId: id, text, mentioned: true, atMentioned: true,
  });

  // 前 3 条 @ 机器人正常触发，且默认保留引用（prepareOutbound 不返回 quote=false）
  const first = await hub.ingest(at("m1", "u1", "@机器人 第一条"));
  assert.equal(first.action, "dispatch");
  assert.equal((await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "回复1" })).quote, undefined);
  assert.equal((await hub.ingest(at("m2", "u1", "@机器人 第二条"))).action, "dispatch");
  assert.equal((await hub.ingest(at("m3", "u1", "@机器人 第三条"))).action, "dispatch");
  assert.equal((await hub.status()).softBlacklist.length, 0, "60 秒内 3 条 @ 未超过阈值，不进软黑名单");

  // 第 4 条（严格大于 3）触发软黑名单：本条不触发，但正常进入群历史缓存
  clock = NOW + 5000;
  const fourth = await hub.ingest(at("m4", "u1", "@机器人 第四条"));
  assert.equal(fourth.action, "drop");
  if (fourth.action === "drop") {
    assert.equal(fourth.reason, "soft_blacklisted");
    assert.equal(fourth.observed, true);
  }
  let status = await hub.status();
  assert.equal(status.softBlacklist.length, 1);
  assert.equal(status.softBlacklist[0].senderId, "u1");
  assert.equal(Date.parse(status.softBlacklist[0].until) - Date.parse(status.softBlacklist[0].startedAt), 20 * 60_000);
  assert.equal(status.softBlacklist[0].remainingSeconds, 1200);

  // 软黑名单期间的未 @ 消息不触发主动插话（Router 也不评估），但进入群历史缓存
  const quiet = await hub.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "m5", text: "软黑名单未@消息", mentioned: false, atMentioned: false }));
  assert.equal(quiet.action, "drop");
  if (quiet.action === "drop") {
    assert.equal(quiet.reason, "soft_blacklisted");
    assert.equal(quiet.observed, true);
  }
  // 冷却 60 秒内再 @：不触发，进入历史缓存
  clock = NOW + 5000 + 30_000;
  const cooling = await hub.ingest(at("m6", "u1", "@机器人 冷却中"));
  assert.equal(cooling.action, "drop");
  if (cooling.action === "drop") {
    assert.equal(cooling.reason, "soft_blacklisted");
    assert.equal(cooling.observed, true);
  }
  status = await hub.status();
  assert.equal(status.stats.router.candidates, 0, "软黑名单用户的未 @ 消息不进入主动插话 Router");
  assert.equal(status.stats.router.triggered, 0);

  // 距上次允许触发满 60 秒：允许触发一次；回复不引用（quote=false），群历史带出软黑名单期间消息
  clock = NOW + 5000 + 60_000;
  const allowed = await hub.ingest(at("m7", "u1", "@机器人 冷却结束"));
  assert.equal(allowed.action, "dispatch");
  if (allowed.action === "dispatch") {
    assert.equal(allowed.historyApplied, true, "软黑名单期间未触发消息已进入群历史缓存");
    assert.match(allowed.message.text, /软黑名单未@消息/);
    assert.match(allowed.message.text, /@机器人 冷却中/);
  }
  const softPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "软黑名单期间回复" });
  assert.equal(softPlan.quote, false, "软黑名单期间该账号触发的回复不引用原消息");
  const afterSoft = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "下一条" });
  assert.equal(afterSoft.quote, undefined, "禁引用标记用后即消");

  // 其他账号不受影响：正常 @ 触发且仍默认引用
  const other = await hub.ingest(at("o1", "u2", "@机器人 别人的消息"));
  assert.equal(other.action, "dispatch");
  assert.equal((await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u2", text: "别人的回复" })).quote, undefined);

  // 管理员频繁 @ 不计入软黑名单、不被降频，回复仍默认引用
  for (let index = 0; index < 5; index += 1) {
    const adminResult = await hub.ingest(at("a" + index, "admin", "@机器人 管理员" + index));
    assert.equal(adminResult.action, "dispatch", "管理员频繁 @ 不受软黑名单限制");
  }
  assert.equal((await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:admin", text: "管理员回复" })).quote, undefined);
  status = await hub.status();
  assert.deepEqual(status.softBlacklist.map((item) => item.senderId), ["u1"], "只有频繁 @ 的非管理员账号进入软黑名单");

  // 冷却内再次 @ 仍不触发
  clock += 10_000;
  const again = await hub.ingest(at("m8", "u1", "@机器人 又来了"));
  assert.equal(again.action, "drop");
  if (again.action === "drop") assert.equal(again.reason, "soft_blacklisted");

  // 20 分钟到期自动解除：恢复默认触发与引用
  clock = NOW + 5000 + 20 * 60_000 + 1;
  const expired = await hub.ingest(at("m9", "u1", "@机器人 到期恢复"));
  assert.equal(expired.action, "dispatch");
  assert.equal((await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "恢复后的回复" })).quote, undefined, "软黑名单到期后恢复默认引用策略");
  status = await hub.status();
  assert.equal(status.softBlacklist.length, 0, "到期软黑名单自动清理");
});

test("软黑名单可配置：60 秒滚动窗口、阈值 1 / 0 关闭、自定义时长与冷却秒数、冷却内媒体 @ 不签发 collect 票据", async () => {
  // 60 秒滚动窗口：t0/t+20/t+50 共 3 条不触发；t+70 时 t0 已滑出窗口仍只有 3 条；t+71 才超过 3 条
  let clock = NOW;
  const rolling = new Hub({ settings: settingsWith({ softBlacklistMentionLimit: 3, softBlacklistCooldownSec: 60 }), now: () => clock });
  const at = (id: string, text = "@机器人") => event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: id, text, mentioned: true, atMentioned: true });
  assert.equal((await rolling.ingest(at("r1"))).action, "dispatch");
  clock = NOW + 20_000;
  assert.equal((await rolling.ingest(at("r2"))).action, "dispatch");
  clock = NOW + 50_000;
  assert.equal((await rolling.ingest(at("r3"))).action, "dispatch");
  clock = NOW + 70_000;
  assert.equal((await rolling.ingest(at("r4"))).action, "dispatch", "t0 的 @ 已滑出 60 秒窗口，当前窗口内仍只有 3 条");
  clock = NOW + 71_000;
  const fifth = await rolling.ingest(at("r5"));
  assert.equal(fifth.action, "drop");
  if (fifth.action === "drop") assert.equal(fifth.reason, "soft_blacklisted");

  // 阈值 1 + 自定义时长 5 分钟 / 冷却 30 秒
  let clock2 = NOW;
  const custom = new Hub({
    settings: settingsWith({ softBlacklistMentionLimit: 1, softBlacklistMinutes: 5, softBlacklistCooldownSec: 30, quoteOnMention: true }),
    now: () => clock2,
  });
  assert.equal((await custom.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "c1", text: "@机器人 1", mentioned: true, atMentioned: true }))).action, "dispatch");
  const second = await custom.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "c2", text: "@机器人 2", mentioned: true, atMentioned: true }));
  assert.equal(second.action, "drop");
  if (second.action === "drop") assert.equal(second.reason, "soft_blacklisted");
  let customStatus = await custom.status();
  assert.equal(Date.parse(customStatus.softBlacklist[0].until) - Date.parse(customStatus.softBlacklist[0].startedAt), 5 * 60_000);
  // 冷却内带媒体 @ 消息：不触发、不签发 collect 票据，正文进历史缓存
  clock2 = NOW + 1000;
  const mediaCooling = await custom.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "c3", text: "@机器人 带图", hasMedia: true, mentioned: true, atMentioned: true }));
  assert.equal(mediaCooling.action, "drop");
  if (mediaCooling.action === "drop") {
    assert.equal(mediaCooling.reason, "soft_blacklisted");
    assert.equal(mediaCooling.observed, true);
  }
  customStatus = await custom.status();
  assert.equal(customStatus.stats.media.submitted, 0, "软黑名单冷却内的媒体 @ 不签发 collect 票据");
  // 30 秒冷却到：允许触发，回复不引用
  clock2 = NOW + 30_000;
  const customAllowed = await custom.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "c4", text: "@机器人 冷却结束", mentioned: true, atMentioned: true }));
  assert.equal(customAllowed.action, "dispatch");
  assert.equal((await custom.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "回复" })).quote, false);
  // 5 分钟到期：恢复
  clock2 = NOW + 5 * 60_000 + 1;
  const customExpired = await custom.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "c5", text: "@机器人 到期", mentioned: true, atMentioned: true }));
  assert.equal(customExpired.action, "dispatch");
  assert.equal((await custom.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:u1", text: "回复" })).quote, undefined);
  customStatus = await custom.status();
  assert.equal(customStatus.softBlacklist.length, 0);

  // 阈值 0 关闭软黑名单：高频 @ 全部正常触发
  const off = new Hub({ settings: settingsWith({ softBlacklistMentionLimit: 0, rateLimitMax: 0 }), now: () => NOW });
  for (let index = 0; index < 6; index += 1) {
    const result = await off.ingest(event({ kind: "group", conversationId: "g1", senderId: "u1", messageId: "x" + index, text: "@机器人 " + index, mentioned: true, atMentioned: true }));
    assert.equal(result.action, "dispatch");
  }
  assert.equal((await off.status()).softBlacklist.length, 0);
  // 配置收敛边界
  assert.equal(sanitizePolicy({ softBlacklistMentionLimit: 999 }).softBlacklistMentionLimit, 100);
  assert.equal(sanitizePolicy({ softBlacklistMentionLimit: 0 }).softBlacklistMentionLimit, 0);
  assert.equal(sanitizePolicy({ softBlacklistMinutes: 0 }).softBlacklistMinutes, 1);
  assert.equal(sanitizePolicy({ softBlacklistCooldownSec: 1 }).softBlacklistCooldownSec, 5);
  assert.equal(sanitizePolicy({}).softBlacklistMentionLimit, 3);
  assert.equal(sanitizePolicy({}).softBlacklistMinutes, 20);
  assert.equal(sanitizePolicy({}).softBlacklistCooldownSec, 60);
});

test("quoteOnMention 复选框：默认 true 时群聊 @ 触发固定引用；关闭后 @ 触发也默认 quote=false（文本与媒体票据路径），显式 channels_hub_quote_reply 仍优先", async () => {
  const offHub = new Hub({ settings: settingsWith({ quoteOnMention: false }), now: () => NOW });
  const at = await offHub.ingest(event({ kind: "group", conversationId: "g1", messageId: "q-1", text: "@机器人 在吗", mentioned: true, atMentioned: true }));
  assert.equal(at.action, "dispatch");
  const plan = await offHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "@触发回复" });
  assert.equal(plan.quote, false, "关闭 quoteOnMention 后群聊 @ 触发回复默认直发不引用");
  const next = await offHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "下一条" });
  assert.equal(next.quote, undefined, "禁引用标记用后即消");

  // 带媒体票据的 @ 触发同样受 quoteOnMention 控制
  const media = await offHub.ingest(event({ kind: "group", conversationId: "g1", messageId: "q-2", text: "@机器人 看图", hasMedia: true, mentioned: true, atMentioned: true }));
  assert.equal(media.action, "collect");
  if (media.action === "collect") {
    const submitted = await offHub.submit({ ticket: media.ticket, attachments: [{ kind: "image", data: PNG_1X1, mime: "image/png", filename: "a.png" }] });
    assert.equal(submitted.action, "dispatch");
    const mediaPlan = await offHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "媒体回复" });
    assert.equal(mediaPlan.quote, false, "关闭 quoteOnMention 后 @ 触发的媒体消息回复同样默认不引用");
  }

  // 关闭开关后，Agent 显式调用 channels_hub_quote_reply 仍可让本条引用
  const env = fakeContext();
  registerTools(env.ctx, offHub);
  const tool = env.tools.find((item) => item.name === "channels_hub_quote_reply");
  assert.ok(tool);
  const session = { id: "s-qon", channel: "hub-qq", account: "acc", peer: "group:g1:200" };
  await offHub.ingest(event({ kind: "group", conversationId: "g1", messageId: "q-3", text: "@机器人 引用这条", mentioned: true, atMentioned: true }));
  assert.equal((await tool!.run({}, session)).quote, true);
  assert.deepEqual(await offHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", sessionId: "s-qon", text: "引用回复" }), { text: "引用回复", quote: true });

  // 默认 true：群聊 @ 触发不产生禁引用标记，子插件默认保留 replyTo
  const onHub = new Hub({ settings: settingsWith({ quoteOnMention: true }), now: () => NOW });
  await onHub.ingest(event({ kind: "group", conversationId: "g1", messageId: "q-4", text: "@机器人 在吗", mentioned: true, atMentioned: true }));
  const onPlan = await onHub.prepareOutbound({ channel: "qq", account: "acc", peer: "group:g1:200", text: "@触发回复" });
  assert.equal(onPlan.quote, undefined, "quoteOnMention=true（默认）时群聊 @ 触发保留引用");
  assert.equal(sanitizePolicy({ quoteOnMention: false }).quoteOnMention, false);
  assert.equal(sanitizePolicy({}).quoteOnMention, true, "未配置时默认勾选：@ 时引用原消息");
});

test("群聊非 @ 触发默认 quote=false，但 Agent 显式调用 channels_hub_quote_reply 后保留引用（quote=true 优先）", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const env = fakeContext();
  registerTools(env.ctx, hub);
  const tool = env.tools.find((item) => item.name === "channels_hub_quote_reply");
  assert.ok(tool);
  const session = { id: "s-group-quote", channel: "hub-qq", account: "acc", peer: "group:g1:200" };
  const base = { channel: "qq" as const, account: "acc", peer: "group:g1:200", sessionId: "s-group-quote" };

  const named = await hub.ingest(event({ kind: "group", conversationId: "g1", messageId: "m-gq", text: "小号 在吗", mentioned: true, atMentioned: false }));
  assert.equal(named.action, "dispatch");
  const explicit = await tool.run({}, session);
  assert.equal(explicit.quote, true);
  const plan = await hub.prepareOutbound({ ...base, text: "显式引用某条消息" });
  assert.deepEqual(plan, { text: "显式引用某条消息", quote: true }, "Agent 显式引用优先于非 @ 触发的默认不引用");
  const next = await hub.prepareOutbound({ ...base, text: "下一条恢复默认" });
  assert.equal(next.quote, undefined, "显式引用与默认禁引用标记都被消费，不残留");

  // 非 @ 触发带媒体的消息（submit 路径）同样默认 quote=false
  const media = await hub.ingest(event({ kind: "group", conversationId: "g1", messageId: "m-gm", text: "看附件", mentioned: true, atMentioned: false, hasMedia: true }));
  assert.equal(media.action, "collect");
  if (media.action === "collect") {
    const submitted = await hub.submit({ ticket: media.ticket, attachments: [{ kind: "image", data: PNG_1X1, mime: "image/png", filename: "a.png" }] });
    assert.equal(submitted.action, "dispatch");
    const mediaPlan = await hub.prepareOutbound({ ...base, text: "媒体回复" });
    assert.equal(mediaPlan.quote, false, "带媒体票据路径也要保留非 @ 触发不引用标记");
  }
});

test("channels_hub_quote_reply 工具：Agent 显式请求私聊引用回复只生效一次，默认不返回 quote", async () => {
  const hub = new Hub({ settings: settingsWith(), now: () => NOW });
  const env = fakeContext();
  registerTools(env.ctx, hub);
  const tool = env.tools.find((item) => item.name === "channels_hub_quote_reply");
  assert.ok(tool, "应注册 channels_hub_quote_reply 工具");
  assert.ok(tool.description.includes("私聊"));
  const session = { id: "s-quote", channel: "hub-qq", account: "acc", peer: "direct:100" };
  const base = { channel: "qq" as const, account: "acc", peer: "direct:100", sessionId: "s-quote" };

  const normal = await hub.prepareOutbound({ ...base, text: "普通回复" });
  assert.deepEqual(normal, { text: "普通回复" });
  assert.equal(normal.quote, undefined);

  const result = await tool.run({}, session);
  assert.equal(result.ok, true);
  assert.equal(result.quote, true);
  const quoted = await hub.prepareOutbound({ ...base, text: "引用回复" });
  assert.deepEqual(quoted, { text: "引用回复", quote: true });
  const next = await hub.prepareOutbound({ ...base, text: "下一条" });
  assert.equal(next.quote, undefined, "引用标记用后即消");

  await expectToolError(() => tool.run({}, { id: "web", channel: "web" }), /不在消息渠道会话中/);
  await expectToolError(() => tool.run({}, { id: "s-no-channel" }), /不在消息渠道会话中/);
});

test("工具预期错误不向宿主抛出：只返回 {ok:false,error}，之后状态与其它渠道工具仍可用", async () => {
  const hub = new Hub({ settings: settingsWith({ ttsMode: "off" }), now: () => NOW });
  const env = fakeContext();
  registerTools(env.ctx, hub, { workspaceRoot: async () => process.cwd() });
  const findTool = (name: string) => {
    const tool = env.tools.find((item) => item.name === name);
    assert.ok(tool, `应注册 ${name}`);
    return tool;
  };
  const qqSession = { id: "s-tool-errors", channel: "hub-qq", account: "acc", peer: "direct:100", sender: "200" };
  const webSession = { id: "web-session", channel: "web" };

  // 复现管理员反馈 1：不存在的图片路径，不应让父插件/子插件故障
  const missing = await expectToolError(
    () => findTool("channels_hub_send_image").run({ path: "absent-test-image.png" }, qqSession),
    /文件不存在或无法访问/,
  );
  assert.equal("queued" in missing, false, "失败时不入队图片");
  const normalPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", sessionId: "s-tool-errors", text: "仍然可以回复" });
  assert.deepEqual(normalPlan, { text: "仍然可以回复" });

  // 复现管理员反馈 2/3：网页会话单独调用 quote_reply / reply_mode，应返回失败回执
  await expectToolError(() => findTool("channels_hub_quote_reply").run({}, webSession), /不在消息渠道会话中/);
  await expectToolError(() => findTool("channels_hub_reply_mode").run({ mode: "text" }, webSession), /不在消息渠道会话中/);

  // 其余工具错误同样只返回回执
  await expectToolError(() => findTool("channels_hub_mute").run({}, webSession), /不在消息渠道会话中/);
  await expectToolError(() => findTool("channels_hub_mute").run({ minutes: 0 }, { ...qqSession, peer: "group:g1:200" }), /1–1440/);
  await expectToolError(() => findTool("channels_hub_send_image").run({}, qqSession), /必须且只能提供一个/);

  // 出错之后：状态工具仍可用、渠道回复/引用等正常功能不受影响
  const status = await findTool("channels_hub_status").run({}, webSession);
  assert.ok(status && typeof status === "object" && Array.isArray((status as any).adapters));
  const quote = await findTool("channels_hub_quote_reply").run({}, qqSession);
  assert.equal(quote.ok, true);
  const quotedPlan = await hub.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:100", sessionId: "s-tool-errors", text: "引用回复" });
  assert.deepEqual(quotedPlan, { text: "引用回复", quote: true });
  const after = await findTool("channels_hub_status").run({}, webSession) as any;
  assert.equal(after.stats.dispatched, 0);
});
