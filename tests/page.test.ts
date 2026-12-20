/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub.ts";
import { BASE, mergePolicyInput, registerHubPage } from "../src/page.ts";
import { DEFAULT_POLICY, sanitizeSettings, type HubSettings } from "../src/config.ts";
import { callHandler, fakeContext } from "./helpers.ts";

function setup() {
  const env = fakeContext();
  let saved: HubSettings | null = null;
  const changed: string[][] = [];
  const hub = new Hub({
    settings: sanitizeSettings({ defaults: DEFAULT_POLICY }),
    save: async (next) => { saved = next; },
    onPolicyChanged: (channels) => changed.push(channels),
    now: () => 1_700_000_000_000,
  });
  registerHubPage(env.ctx, hub);
  return { env, hub, changed, get saved() { return saved; } };
}

test("父插件设置页注册在 /plugins/channels-hub/，包含六类渠道与全部统一策略字段", async () => {
  const { env } = setup();
  assert.equal(env.pages.length, 1);
  assert.equal(env.pages[0].path, BASE);
  assert.equal(env.pages[0].entry.title, "消息渠道中心");
  assert.equal(env.pages[0].entry.settings, true);
  assert.equal(env.pages[0].entry.navigation, true);
  assert.deepEqual(env.apis.map((api) => api.path).sort(), [BASE + "api/config", BASE + "api/status"]);
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["消息渠道中心", "主插件媒体处理", "音频自动转文字", "文本类文件只缓存原始文件并返回路径（由模型按需读取）", "缓存保留天数（1–365，默认 7）", "单个缓存文件大小上限（字节，64 KiB–64 MiB，默认 16 MiB）", "单轮最大附件数（1–32）", "媒体票据有效期（秒，10–600）", "视频下载/处理上限（字节，64 KiB–64 MiB）", "暂时禁言默认时长（分钟，1–1440）", "channels_hub_mute", "软黑名单：每分钟 @ 机器人次数阈值（0 关闭，默认 3）", "软黑名单时长（分钟，1–1440，默认 20）", "软黑名单期间触发冷却（秒，5–3600，默认 60）", "语音回复（父插件 TTS）", "自主选择（由 Agent 决定文字或语音，语音失败回退文字）", "channels_hub_reply_mode", "长回复转图片字数阈值（50–5000）", "启用超长回复转图片", "转图片时同时发送文字版", "QQ（OneBot 11）", "QQ 官方机器人", "KOOK", "飞书", "Telegram", "Discord", "用户白名单", "群 / 频道黑名单", "管理员", "屏蔽关键词", "忽略前缀", "权限档位", "群聊只理会 @ 机器人的消息", "群聊被 @ 时引用原消息", "跟随宿主当前会话（与 Web 共用会话）", "启用主动插话 Router（默认关闭）", "主动插话概率（1–100%）", "最少未 @ 消息间隔（0–100）", "同群冷却（秒，0–3600）", "同一发送者冷却（秒，0–3600）", "重连 0 次"]) {
    assert.ok(page.body.includes(label), "页面应包含：" + label);
  }
  assert.ok(page.body.includes("/plugins/channels-hub/"));
  assert.ok(page.body.includes("api/config"));
});

test("渠道卡片标签页：默认策略与每个已配置账号合并到同一张卡片，各渠道独立", async () => {
  const { env, hub } = setup();
  await hub.policy("qq", "acct-1");
  await hub.policy("qq", "acct-2");
  await hub.policy("feishu", "fs-1");
  await hub.reportAdapter({ channel: "telegram", account: "tg-1", state: "online" });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  // 六个渠道各一张卡片（默认策略与账号不再拆成独立 fieldset）
  assert.equal((page.body.match(/class="channel-card"/g) ?? []).length, 6);
  assert.equal(page.body.includes("<fieldset class=\"account\""), false);
  // 左侧竖向平铺标签：概览 / 媒体处理 / 六个渠道
  assert.ok(page.body.includes("<div class=\"layout\">"));
  assert.ok(page.body.includes("class=\"side-tabs\" role=\"tablist\" aria-label=\"消息渠道中心分类\" aria-orientation=\"vertical\""));
  const sideKeys = [...page.body.matchAll(/<button[^>]*class="side-tab"[^>]*data-side-tab="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(sideKeys, ["overview", "media", "qq", "qqofficial", "kook", "feishu", "telegram", "discord"]);
  for (const label of ["概览", "媒体处理", "图片 · 语音 · 文件 · 视频", "OneBot 11 · 策略与账号", "官方机器人 · 策略与账号", "开黑啦 · 策略与账号", "开放平台 · 策略与账号", "Bot API · 策略与账号", "Gateway · 策略与账号"]) {
    assert.ok(page.body.includes(label), "侧栏应包含：" + label);
  }
  // 默认只展开概览面板，其余面板 hidden，由脚本切换
  assert.ok(page.body.includes("id=\"panel_overview\" class=\"card side-panel\" data-side-panel=\"overview\" role=\"tabpanel\" aria-labelledby=\"navtab_overview\">"));
  for (const key of ["media", "qq", "qqofficial", "kook", "feishu", "telegram", "discord"]) {
    assert.match(page.body, new RegExp("id=\"panel_" + key + "\" class=\"card side-panel\" data-side-panel=\"" + key + "\"[^>]* hidden>"));
  }
  assert.ok(page.body.includes("data-channel-dot=\"qq\""));
  assert.ok(page.body.includes("data-side-dot=\"media\""));
  const tabsFor = (channel: string) =>
    [...page.body.matchAll(new RegExp(`data-tab-target="tab_${channel}_[^"]+"`, "g"))].map((match) => match[0]);
  assert.deepEqual(tabsFor("qq"), [
    "data-tab-target=\"tab_qq_default\"",
    "data-tab-target=\"tab_qq_acct_0\"",
    "data-tab-target=\"tab_qq_acct_1\"",
  ]);
  assert.deepEqual(tabsFor("feishu"), [
    "data-tab-target=\"tab_feishu_default\"",
    "data-tab-target=\"tab_feishu_acct_0\"",
  ]);
  assert.deepEqual(tabsFor("telegram"), [
    "data-tab-target=\"tab_telegram_default\"",
    "data-tab-target=\"tab_telegram_acct_0\"",
  ]);
  assert.deepEqual(tabsFor("discord"), ["data-tab-target=\"tab_discord_default\""]);
  // 标签文字与面板一一对应
  assert.ok(page.body.includes(">渠道默认策略</button>"));
  assert.ok(page.body.includes(">账号 acct-1</button>"));
  assert.ok(page.body.includes(">账号 acct-2</button>"));
  assert.ok(page.body.includes(">账号 fs-1</button>"));
  assert.match(page.body, /id="tab_qq_default" data-tab-panel="qq:default"/);
  assert.match(page.body, /id="tab_qq_acct_0" data-tab-panel="qq:account:acct-1"/);
  assert.match(page.body, /id="tab_qq_acct_1" data-tab-panel="qq:account:acct-2"/);
  assert.match(page.body, /id="tab_feishu_acct_0" data-tab-panel="feishu:account:fs-1"/);
  // 卡片头部显示账号数量提示；账号面板仍保留继承复选框与独立输入前缀
  assert.ok(page.body.includes("渠道默认策略 + 2 个账号标签页"));
  assert.ok(page.body.includes("渠道默认策略 + 1 个账号标签页"));
  assert.ok(page.body.includes("暂无已配置账号"));
  assert.match(page.body, /id="acct_qq_0_inherit" type="checkbox" checked/);
  // 脚本绑定标签切换（渠道内标签 + 左侧竖向标签）与启用状态圆点
  assert.ok(page.body.includes("function activateTab"));
  assert.ok(page.body.includes("muteDefaultMinutes: num('muteDefaultMinutes')"), "前端提交策略时收集暂时禁言默认时长");
  assert.ok(page.body.includes("quoteOnMention: checked('quoteOnMention')"), "前端提交策略时收集「群聊被 @ 时引用原消息」复选框");
  assert.ok(page.body.includes("followCurrentSession: checked('followCurrentSession')"), "前端提交策略时收集「跟随宿主当前会话」复选框");
  assert.ok(page.body.includes("id=\"qq_followCurrentSession\""), "渠道默认策略包含跟随当前会话复选框");
  assert.ok(page.body.includes("id=\"acct_qq_0_followCurrentSession\""), "账号覆盖策略包含跟随当前会话复选框");
  assert.ok(page.body.includes("softBlacklistMentionLimit: num('softBlacklistMentionLimit')"), "前端提交策略时收集软黑名单阈值");
  assert.ok(page.body.includes("softBlacklistMinutes: num('softBlacklistMinutes')"), "前端提交策略时收集软黑名单时长");
  assert.ok(page.body.includes("softBlacklistCooldownSec: num('softBlacklistCooldownSec')"), "前端提交策略时收集软黑名单触发冷却");
  assert.ok(page.body.includes("channels_hub_quote_reply"), "页面提示显式引用工具");
  assert.ok(page.body.includes("closest('.tab')"));
  assert.ok(page.body.includes("function activateSideTab"));
  assert.ok(page.body.includes("function syncSideDots"));
  assert.ok(page.body.includes("ArrowDown"));
  assert.ok(page.body.includes("tab-panel"));
});

test("渠道级开关隐藏左侧标签：禁用渠道不出现在左侧竖向标签中，面板仍保留供表单收集；启用后恢复显示", async () => {
  const { env, hub } = setup();
  await hub.setChannelEnabled({ channel: "qq", enabled: false });
  await hub.setChannelEnabled({ channel: "telegram", enabled: false });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  // 左侧仍渲染全部按钮但禁用渠道带 hidden，CSS .side-tab[hidden]{display:none} 使其不显示
  for (const channel of ["qq", "telegram"]) {
    assert.match(page.body, new RegExp("id=\"navtab_" + channel + "\"[^>]* hidden>"));
    assert.match(page.body, new RegExp("id=\"panel_" + channel + "\"[^>]* hidden>"));
  }
  for (const channel of ["qqofficial", "kook", "feishu", "discord"]) {
    assert.doesNotMatch(page.body, new RegExp("id=\"navtab_" + channel + "\"[^>]* hidden>"));
  }
  assert.ok(page.body.includes(".side-tab[hidden]{display:none}"));
  // 禁用渠道的表单控件仍保留，保存不会被清空
  assert.ok(page.body.includes("id=\"qq_enabled\""));
  assert.ok(page.body.includes("id=\"telegram_enabled\""));
  // 展开时仍只显示概览
  assert.ok(page.body.includes("id=\"panel_overview\" class=\"card side-panel\" data-side-panel=\"overview\" role=\"tabpanel\" aria-labelledby=\"navtab_overview\">"));
  // 客户端轮询状态时同步隐藏/显示左侧渠道标签
  assert.ok(page.body.includes("function syncChannelTabs"));
  assert.ok(page.body.includes("tab.hidden = !enabled"));
  assert.ok(page.body.includes("function visibleSideTabs"));
  // 重新启用后标签不再带 hidden
  await hub.setChannelEnabled({ channel: "qq", enabled: true });
  const again = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.doesNotMatch(again.body, /id="navtab_qq"[^>]* hidden>/);
  assert.match(again.body, /id="navtab_telegram"[^>]* hidden>/);
});

test("保存配置合并六个渠道的字段，收敛后落盘并广播策略变更", async () => {
  const state = setup();
  const { env, hub, changed } = state;
  const configApi = env.apis.find((api) => api.path === BASE + "api/config")!;
  const response = await callHandler(configApi.handler, {
    body: {
      channels: {
        qq: { enabled: false, permission: "full", ttsMode: "voice_only", longReplyToImage: true, longReplyToImageThreshold: 180, longReplyToImageKeepText: true, direct: false, groupRequireMention: false, quoteOnMention: false, groupSession: "group", followCurrentSession: true, allowUsers: ["u1", "u1", "u2"], admins: ["admin"], blockedKeywords: ["广告"], ignoredPrefixes: ["#"], historyCount: 9, rateLimitMax: 3, muteDefaultMinutes: 20, softBlacklistMentionLimit: 5, softBlacklistMinutes: 30, softBlacklistCooldownSec: 120, activeInterjectEnabled: true, activeInterjectChance: 25, activeInterjectMinMessages: 8, activeInterjectCooldownSec: 45, activeInterjectUserCooldownSec: 300 },
        telegram: { permission: "off", allowGroups: ["-1001"] },
      },
      media: { transcribeAudio: false, maxFileBytes: 2048, textFileMaxChars: 500, maxAttachments: 12, ticketTtlSec: 45, maxVideoBytes: 10485760, cacheRetentionDays: 3, cacheMaxFileBytes: 131072 },
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.status.policies.qq.enabled, false);
  assert.equal(response.json.status.policies.qq.permission, "full");
  assert.deepEqual(response.json.status.policies.qq.allowUsers, ["u1", "u2"]);
  assert.equal(response.json.status.policies.qq.historyCount, 9);
  assert.equal(response.json.status.policies.qq.ttsMode, "voice_only");
  assert.equal(response.json.status.policies.qq.longReplyToImage, true);
  assert.equal(response.json.status.policies.qq.longReplyToImageThreshold, 180);
  assert.equal(response.json.status.policies.qq.longReplyToImageKeepText, true);
  assert.equal(response.json.status.policies.qq.muteDefaultMinutes, 20);
  assert.equal(response.json.status.policies.qq.quoteOnMention, false);
  assert.equal(response.json.status.policies.qq.followCurrentSession, true);
  assert.equal(response.json.status.policies.discord.followCurrentSession, false, "未提交的渠道保持默认不跟随当前会话");
  assert.equal(response.json.status.policies.qq.softBlacklistMentionLimit, 5);
  assert.equal(response.json.status.policies.qq.softBlacklistMinutes, 30);
  assert.equal(response.json.status.policies.qq.softBlacklistCooldownSec, 120);
  assert.equal(response.json.status.policies.discord.softBlacklistMentionLimit, 3, "未提交的渠道保持默认软黑名单阈值 3");
  assert.equal(response.json.status.policies.discord.softBlacklistMinutes, 20, "未提交的渠道保持默认软黑名单时长 20 分钟");
  assert.equal(response.json.status.policies.discord.softBlacklistCooldownSec, 60, "未提交的渠道保持默认软黑名单冷却 60 秒");
  assert.equal(response.json.status.policies.discord.quoteOnMention, true, "未提交的渠道保持默认「@ 时引用原消息」勾选");
  assert.equal(response.json.status.policies.discord.muteDefaultMinutes, 15, "未提交的渠道保持默认暂时禁言时长 15 分钟");
  assert.equal(response.json.status.policies.qq.activeInterjectEnabled, true);
  assert.equal(response.json.status.policies.qq.activeInterjectChance, 25);
  assert.equal(response.json.status.policies.qq.activeInterjectMinMessages, 8);
  assert.equal(response.json.status.policies.qq.activeInterjectCooldownSec, 45);
  assert.equal(response.json.status.policies.qq.activeInterjectUserCooldownSec, 300);
  assert.equal(response.json.status.media.transcribeAudio, false);
  assert.equal(response.json.status.media.maxFileBytes, 2048);
  assert.equal(response.json.status.media.textFileMaxChars, 500);
  assert.equal(response.json.status.media.maxAttachments, 12);
  assert.equal(response.json.status.media.ticketTtlSec, 45);
  assert.equal(response.json.status.media.maxVideoBytes, 10485760);
  assert.equal(response.json.status.media.cacheRetentionDays, 3);
  assert.equal(response.json.status.media.cacheMaxFileBytes, 131072);
  assert.equal(response.json.status.policies.telegram.permission, "off");
  assert.deepEqual(response.json.status.policies.telegram.allowGroups, ["-1001"]);
  assert.equal(response.json.status.policies.discord.permission, "ask", "未提交的渠道保持原值");
  const persisted = state.saved as HubSettings | null;
  assert.ok(persisted);
  assert.equal(persisted.channels.qq.groupSession, "group");
  assert.equal(persisted.channels.qq.longReplyToImage, true);
  assert.equal(persisted.channels.qq.longReplyToImageThreshold, 180);
  assert.equal(persisted.channels.qq.longReplyToImageKeepText, true);
  assert.equal(persisted.channels.qq.muteDefaultMinutes, 20);
  assert.equal(persisted.channels.qq.softBlacklistMentionLimit, 5);
  assert.equal(persisted.channels.qq.softBlacklistMinutes, 30);
  assert.equal(persisted.channels.qq.softBlacklistCooldownSec, 120);
  assert.equal(persisted.channels.qq.quoteOnMention, false);
  assert.equal(persisted.channels.qq.followCurrentSession, true);
  assert.equal(persisted.channels.qq.activeInterjectEnabled, true);
  assert.equal(persisted.media.maxAttachments, 12);
  assert.equal(persisted.media.ticketTtlSec, 45);
  assert.equal(persisted.media.maxVideoBytes, 10485760);
  assert.equal(persisted.media.cacheRetentionDays, 3);
  assert.equal(persisted.media.cacheMaxFileBytes, 131072);
  assert.equal(persisted.channels.qq.activeInterjectChance, 25);
  assert.deepEqual(changed, [["qq", "qqofficial", "kook", "feishu", "telegram", "discord"]]);
  // 再次提交只改一个字段，不应把上次的 admins 清空
  const second = await callHandler(configApi.handler, { body: { channels: { qq: { rateLimitMax: 5 } } } });
  assert.equal(second.json.ok, true);
  assert.deepEqual(second.json.status.policies.qq.admins, ["admin"]);
  assert.equal(second.json.status.policies.qq.rateLimitMax, 5);
  assert.equal(hub.policy("qq").rateLimitMax, 5);
  assert.equal(second.json.status.policies.qq.ttsMode, "voice_only", "未提交 ttsMode 保持原值");
  assert.equal(second.json.status.policies.qq.muteDefaultMinutes, 20, "未提交暂时禁言默认时长保持原值");
  assert.equal(second.json.status.policies.qq.quoteOnMention, false, "未提交「群聊被 @ 时引用原消息」保持原值");
  assert.equal(second.json.status.policies.qq.followCurrentSession, true, "未提交「跟随当前会话」保持原值");
  assert.equal(second.json.status.policies.qq.softBlacklistMentionLimit, 5, "未提交软黑名单阈值保持原值");
  assert.equal(second.json.status.policies.qq.softBlacklistMinutes, 30, "未提交软黑名单时长保持原值");
  assert.equal(second.json.status.policies.qq.softBlacklistCooldownSec, 120, "未提交软黑名单冷却保持原值");
  assert.equal(second.json.status.policies.qq.activeInterjectEnabled, true, "未提交主动插话配置保持原值");
  assert.equal(second.json.status.policies.qq.activeInterjectChance, 25);
  assert.equal(second.json.status.policies.qq.longReplyToImage, true, "未提交长回复转图片配置保持原值");
  assert.equal(second.json.status.policies.qq.longReplyToImageThreshold, 180);
  assert.equal(second.json.status.media.transcribeAudio, false, "未提交 media 保持原值");
});

test("配置接口拒绝非法 JSON / 数组对象，状态接口返回总览与入站统计", async () => {
  const { env, hub } = setup();
  const configApi = env.apis.find((api) => api.path === BASE + "api/config")!;
  const statusApi = env.apis.find((api) => api.path === BASE + "api/status")!;
  const bad = await callHandler(configApi.handler, { body: "[1,2,3]" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const broken = await callHandler(configApi.handler, { body: "{bad json" });
  assert.equal(broken.status, 400);
  assert.equal(broken.json.ok, false);
  await hub.reportAdapter({ channel: "qq", account: "123", state: "online", detail: "已连接", identity: "小号（123）" });
  await hub.ingest({ channel: "qq", account: "123", kind: "direct", conversationId: "100", senderId: "200", messageId: "m1", text: "你好", senderName: "小明" });
  const status = await callHandler(statusApi.handler, { body: {} });
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.status.stats.dispatched, 1);
  assert.equal(status.json.status.adapters[0].account, "123");
  assert.equal(status.json.status.recent[0].preview, "你好");
});

test("人格路由与账号级覆盖：设置页渲染已知账号、保存覆盖/继承、拒绝不存在的人格", async () => {
  const state = setup();
  const { env, hub } = state;
  await hub.policy("qq", "acct-1");
  await hub.reportAdapter({ channel: "qq", account: "acct-2", state: "online" });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["消息人格路由", "跟随当前 Web 人格（active）", "工作人格（work）", "鲸鲸（whale）", "账号 acct-1", "账号 acct-2", "继承渠道默认策略", "acct_qq_0_inherit", "acct_qq_1_inherit"]) {
    assert.ok(page.body.includes(label), "页面应包含：" + label);
  }
  // 默认账号级 checkbox 勾选继承
  assert.match(page.body, /id="acct_qq_0_inherit" type="checkbox" checked/);
  const configApi = env.apis.find((api) => api.path === BASE + "api/config")!;
  // 保存账号覆盖（persona=work）+ 渠道默认 persona=whale
  const saved = await callHandler(configApi.handler, {
    body: {
      channels: { qq: { persona: "whale" } },
      accounts: { qq: {
        "acct-1": { persona: "work", permission: "full", ttsMode: "voice_only", allowUsers: ["u1"] },
        "acct-2": { persona: "active", historyCount: 3 },
      } },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.ok, true);
  assert.equal(saved.json.status.policies.qq.persona, "whale");
  assert.equal(saved.json.status.accountPolicies.qq["acct-1"].persona, "work");
  assert.equal(saved.json.status.accountPolicies.qq["acct-1"].permission, "full");
  assert.equal(saved.json.status.accountPolicies.qq["acct-1"].ttsMode, "voice_only");
  assert.deepEqual(saved.json.status.accountPolicies.qq["acct-1"].allowUsers, ["u1"]);
  assert.equal(saved.json.status.accountPolicies.qq["acct-2"].historyCount, 3);
  assert.equal(saved.json.status.accountPolicies.qq["acct-2"].permission, "ask", "账号覆盖未写字段继承渠道默认");
  assert.deepEqual(saved.json.status.knownAccounts.qq, ["acct-1", "acct-2"]);
  assert.equal((state.saved as HubSettings | null)?.accounts.qq?.["acct-1"].persona, "work");
  // 保存未知人格被拒绝
  const badPersona = await callHandler(configApi.handler, { body: { channels: { qq: { persona: "ghost" } } } });
  assert.equal(badPersona.status, 400);
  assert.equal(badPersona.json.ok, false);
  assert.match(badPersona.json.error, /人格不存在：ghost/);
  const badAccountPersona = await callHandler(configApi.handler, { body: { accounts: { qq: { "acct-1": { persona: "ghost" } } } } });
  assert.equal(badAccountPersona.status, 400);
  assert.match(badAccountPersona.json.error, /人格不存在：ghost/);
  // 勾选继承（提交 null）删除该账号覆盖，渠道默认保持不变
  const inherited = await callHandler(configApi.handler, { body: { accounts: { qq: { "acct-1": null } } } });
  assert.equal(inherited.status, 200);
  assert.equal(inherited.json.ok, true);
  assert.equal(inherited.json.status.accountPolicies.qq["acct-1"], undefined);
  assert.ok(inherited.json.status.accountPolicies.qq["acct-2"]);
  assert.equal(inherited.json.status.policies.qq.persona, "whale");
  // 非法账号 ID 拒绝
  const badAccount = await callHandler(configApi.handler, { body: { accounts: { qq: { "bad id": { permission: "full" } } } } });
  assert.equal(badAccount.status, 400);
  assert.match(badAccount.json.error, /账号 ID 无效/);
});

test("页面脚本处理数组字段与权限枚举，提交格式与 mergePolicyInput 一致", async () => {
  const current = sanitizeSettings({});
  const merged = mergePolicyInput(current, { channels: { qq: { permission: "full", ttsMode: "voice_and_text", blockedKeywords: ["a", "b"] } }, media: { readTextFiles: false } });
  assert.equal((merged.channels as any).qq.permission, "full");
  assert.equal((merged.channels as any).qq.ttsMode, "voice_and_text");
  assert.deepEqual((merged.channels as any).qq.blockedKeywords, ["a", "b"]);
  assert.equal((merged.media as any).readTextFiles, false);
  assert.equal((merged.media as any).transcribeAudio, current.media.transcribeAudio);
  assert.equal((merged.channels as any).feishu.permission, current.channels.feishu.permission);
});
