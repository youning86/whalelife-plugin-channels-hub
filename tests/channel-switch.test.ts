/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerQQPage } from "../sub/qq/src/page.ts";
import { registerFeishuPage } from "../sub/feishu/src/page.ts";
import { registerTelegramPage } from "../sub/telegram/src/page.ts";
import { registerDiscordPage } from "../sub/discord/src/page.ts";
import { registerQQOfficialPage } from "../sub/qqofficial/src/page.ts";
import { registerDingTalkPage } from "../sub/dingtalk/src/page.ts";
import { registerKookPage } from "../sub/kook/src/page.ts";
import { callHandler, fakeContext, fakeHub } from "./helpers.ts";

const PAGES = [
  { channel: "qq", title: "QQ（OneBot 11）", register: registerQQPage },
  { channel: "qqofficial", title: "QQ 官方机器人", register: registerQQOfficialPage },
  { channel: "dingtalk", title: "钉钉", register: registerDingTalkPage },
  { channel: "kook", title: "KOOK", register: registerKookPage },
  { channel: "feishu", title: "飞书", register: registerFeishuPage },
  { channel: "telegram", title: "Telegram", register: registerTelegramPage },
  { channel: "discord", title: "Discord", register: registerDiscordPage },
] as const;

const stubOptions = (env: any) => ({
  ctx: env.ctx,
  getAccounts: () => [],
  saveAccounts: async (_accounts: unknown) => {},
  status: async () => ({ accounts: [], events: [] }),
  test: async (_id: string) => ({ ok: true, detail: "" }),
});

test("七个渠道子插件页标题下都有渠道级启用复选框，勾选后即时调用父插件启停 API 并持久化", async () => {
  for (const item of PAGES) {
    const env = fakeContext();
    const hub = fakeHub();
    env.ctx.provide("channels-hub", hub);
    item.register(stubOptions(env) as any);
    const page = await callHandler(env.pages[0].handler, { method: "GET" });
    assert.equal(page.status, 200, item.channel);
    assert.ok(page.body.includes("<h1>" + item.title + "</h1>"), item.channel + " 标题");
    assert.match(page.body, /id="channelEnabled" type="checkbox" checked/, item.channel + " 默认启用");
    assert.ok(page.body.includes("启用此渠道"), item.channel + " 复选框文字");
    assert.ok(page.body.includes("id=\"channelEnabledState\""));
    assert.ok(page.body.includes("api/channel-enabled"));
    assert.ok(page.body.includes("channelEnabledBox.addEventListener('change'"));
    const titleAt = page.body.indexOf("<h1>" + item.title + "</h1>");
    const switchAt = page.body.indexOf("id=\"channelEnabled\"");
    const descAt = page.body.indexOf("class=\"muted\"");
    assert.ok(titleAt >= 0 && switchAt > titleAt && switchAt < descAt, item.channel + " 复选框应位于标题下、说明上方");
    // 即时禁用：无需点保存按钮，直接写父插件渠道开关
    const api = env.apis.find((entry) => entry.path.endsWith("api/channel-enabled"))!;
    assert.ok(api, item.channel + " 应注册即时开关 API");
    const disabled = await callHandler(api.handler, { body: { enabled: false } });
    assert.equal(disabled.status, 200);
    assert.deepEqual(disabled.json, { ok: true, enabled: false });
    assert.deepEqual(hub.channelSwitches.at(-1), { channel: item.channel, enabled: false });
    // 刷新页面后复选框保持未勾选
    const reloaded = await callHandler(env.pages[0].handler, { method: "GET" });
    assert.match(reloaded.body, /id="channelEnabled" type="checkbox">/, item.channel + " 禁用后未勾选");
    assert.equal(reloaded.body.includes("id=\"channelEnabled\" type=\"checkbox\" checked"), false);
    assert.ok(reloaded.body.includes("已禁用"));
    // 再启用
    const enabled = await callHandler(api.handler, { body: { enabled: true } });
    assert.deepEqual(enabled.json, { ok: true, enabled: true });
    assert.deepEqual(hub.channelSwitches.at(-1), { channel: item.channel, enabled: true });
    // 非法请求被拒
    const bad = await callHandler(api.handler, { body: { enabled: "yes" } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /enabled 必须是布尔值/);
  }
});

test("旧父插件没有 setChannelEnabled 时隐藏渠道开关并给出明确错误，不影响子插件页面其余功能", async () => {
  const env = fakeContext();
  const hub = fakeHub();
  delete (hub as any).setChannelEnabled;
  env.ctx.provide("channels-hub", hub);
  registerDiscordPage(stubOptions(env) as any);
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("<h1>Discord</h1>"));
  assert.equal(page.body.includes("id=\"channelEnabled\""), false);
  assert.equal(page.body.includes("启用此渠道"), false);
  const api = env.apis.find((entry) => entry.path.endsWith("api/channel-enabled"))!;
  const result = await callHandler(api.handler, { body: { enabled: false } });
  assert.equal(result.status, 400);
  assert.equal(result.json.ok, false);
  assert.match(result.json.error, /setChannelEnabled/);
});
