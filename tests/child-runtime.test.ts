/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ChannelChild, outgoingMessageFor } from "../shared/child-runtime.ts";
import { HUB_EVENT_POLICY_CHANGED, type ChannelPolicy } from "../shared/contract.ts";
import { fakeContext, fakeHub, PNG_1X1, policyFor } from "./helpers.ts";

async function setup(policyOverrides: Partial<ChannelPolicy> = {}, options: { enabled?: boolean } = {}) {
  const env = fakeContext();
  const hub = fakeHub(policyOverrides);
  hub.policies.set("qq", policyFor(policyOverrides));
  const sent: any[] = [];
  const child = new ChannelChild(env.ctx, hub, {
    channel: "qq", name: "QQ（OneBot 11）", account: "123456", enabled: options.enabled !== false,
    send: async (message, options) => { sent.push({ message, options }); },
  });
  await child.start();
  return { env, hub, child, sent };
}

test("启动时按父插件策略注册 hub-qq 适配器，并启用 active persona", async () => {
  const { env, hub, child } = await setup({ permission: "full" });
  assert.equal(env.registeredAdapters.length, 1);
  const adapter = env.registeredAdapters[0];
  assert.equal(adapter.id, "hub-qq");
  assert.equal(adapter.name, "QQ（OneBot 11）");
  assert.equal(adapter.account, "123456");
  assert.equal(adapter.permission, "full");
  assert.equal(adapter.personaMode, "active");
  assert.equal(child.permission, "full");
  assert.equal(child.status().registered, true);
  assert.equal(hub.policies.get("qq")?.permission, "full");
});

test("父插件 enabled=false 时注册适配器但 permission 降为 off", async () => {
  const { env, child } = await setup({ enabled: false, permission: "full" });
  assert.equal(env.registeredAdapters[0].permission, "off");
  assert.equal(child.permission, "off");
});

test("媒体消息两阶段：父插件 collect 后才收集附件，submit 后父插件返回图片并交宿主 receive", async () => {
  const { env, hub, child } = await setup();
  let collected = 0;
  let seenLimits: any = null;
  const result = await child.deliver({
    kind: "direct", conversationId: "100", senderId: "200", senderName: "小明",
    messageId: "m1", text: "看图", mentioned: false, hasMedia: true,
  }, {
    collectAttachments: async (limits) => {
      collected += 1; seenLimits = limits;
      return [{ kind: "image", mime: "image/png", data: PNG_1X1 }];
    },
  });
  assert.equal(result.action, "dispatch");
  assert.equal(collected, 1);
  assert.equal(seenLimits.image, 4 * 1024 * 1024);
  assert.equal(seenLimits.audio, 16 * 1024 * 1024);
  assert.equal(seenLimits.file, 1048576);
  assert.equal(hub.ingestCalls.length, 1);
  assert.equal(hub.ingestCalls[0].channel, "qq");
  assert.equal(hub.ingestCalls[0].account, "123456");
  assert.equal(hub.submitCalls.length, 1);
  assert.equal(hub.submitCalls[0].attachments.length, 1);
  const handle = env.handles[0];
  assert.equal(handle.receiveCalls.length, 1);
  assert.equal(handle.receiveCalls[0].message.peer, "direct:100");
  assert.equal(handle.receiveCalls[0].message.images.length, 1);
  assert.equal(handle.receiveCalls[0].message.images[0].type, "image");
  assert.equal(handle.receiveCalls[0].message.images[0].data, PNG_1X1);
  assert.ok(handle.receiveCalls[0].options.signal instanceof AbortSignal);
  const status = child.status();
  assert.deepEqual(status.counts, { received: 1, dispatched: 1, dropped: 0, failed: 0 });
  assert.equal(status.events[0].kind, "reply");
  assert.equal(status.events[0].ok, true);
});

test("父插件过滤时绝不收集/下载附件，返回父插件 drop 结果并计数", async () => {
  const { env, hub, child } = await setup();
  hub.nextResults.push({ action: "drop", channel: "qq", account: "123456", reason: "not_mentioned", observed: true });
  let collected = 0;
  const result = await child.deliver({
    kind: "group", conversationId: "g", senderId: "u1", messageId: "m1", text: "随便说说", mentioned: false, hasMedia: true,
  }, { collectAttachments: async () => { collected += 1; return []; } });
  assert.equal(result.action, "drop");
  if (result.action === "drop") assert.equal(result.reason, "not_mentioned");
  assert.equal(collected, 0, "未放行时不能下载附件");
  assert.equal(hub.submitCalls.length, 0);
  assert.equal(env.handles[0].receiveCalls.length, 0);
  assert.deepEqual(child.status().counts, { received: 1, dispatched: 0, dropped: 1, failed: 0 });
  assert.equal(child.status().events[0].kind, "observed");
});

test("collect 后 submit 返回 drop 时同样不调用宿主；收集回调抛错按空附件继续 submit", async () => {
  const { env, hub, child } = await setup();
  hub.nextSubmitResults.push({ action: "drop", channel: "qq", account: "123456", reason: "blocked_keyword" });
  const first = await child.deliver({
    kind: "direct", conversationId: "100", senderId: "200", messageId: "m1", text: "", mentioned: false, hasMedia: true,
  }, { collectAttachments: async () => { throw new Error("平台下载失败"); } });
  assert.equal(first.action, "drop");
  assert.equal(hub.submitCalls.length, 1);
  assert.deepEqual(hub.submitCalls[0].attachments, []);
  assert.equal(env.handles[0].receiveCalls.length, 0);
  assert.equal(child.status().counts.dropped, 1);
  // 放行后仍为空正文且无图片：子插件兜底丢弃
  const second = await child.deliver({
    kind: "direct", conversationId: "100", senderId: "200", messageId: "m2", text: "", mentioned: false, hasMedia: true,
  }, { collectAttachments: async () => [] });
  assert.equal(second.action, "drop");
  assert.equal(env.handles[0].receiveCalls.length, 0);
  assert.equal(child.status().counts.dropped, 2);
});

test("父插件判定服务抛错时返回 failed 并记录，不抛给平台循环", async () => {
  const { env, hub, child } = await setup();
  hub.ingest = async () => { throw new Error("父插件不可用"); };
  const result = await child.deliver({
    kind: "direct", conversationId: "100", senderId: "200", messageId: "m1", text: "hi", mentioned: false,
  });
  assert.equal(result.action, "drop");
  if (result.action === "drop") {
    assert.equal(result.reason, "failed");
    assert.match(result.error ?? "", /父插件不可用/);
  }
  assert.equal(child.status().counts.failed, 0, "父插件判定失败计入 dropped");
  assert.match(child.status().lastError, /父插件不可用/);
  assert.ok(env.logs.some((entry) => entry.level === "warn"));
});

test("收到 policy-changed 后重读 permission，变化时重注册适配器并释放旧句柄", async () => {
  const { env, hub } = await setup({ permission: "ask" });
  assert.equal(env.registeredAdapters.length, 1);
  assert.equal(env.handles[0].disposed, false);
  hub.policies.set("qq", policyFor({ permission: "full" }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(env.handles[0].disposed, true);
  assert.equal(env.registeredAdapters.length, 2);
  assert.equal(env.registeredAdapters[1].id, "hub-qq");
  assert.equal(env.registeredAdapters[1].account, "123456");
  assert.equal(env.registeredAdapters[1].permission, "full");
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["telegram"] });
  assert.equal(env.registeredAdapters.length, 2);
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(env.registeredAdapters.length, 2);
});

test("策略事件处理抛错只记录 warn，不让事件异常冒泡", async () => {
  const { env, hub } = await setup();
  hub.policy = async () => { throw new Error("boom"); };
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.ok(env.logs.some((entry) => entry.level === "warn" && /刷新渠道策略失败/.test(entry.message)));
});

test("reconfigure 停用会释放句柄；启用时按当前策略重新注册", async () => {
  const { env, child } = await setup({ permission: "ask" });
  await child.reconfigure({ enabled: false });
  assert.equal(env.handles[0].disposed, true);
  assert.equal(child.status().registered, false);
  assert.equal(child.permission, null);
  await child.reconfigure({ enabled: true });
  assert.equal(env.registeredAdapters.length, 2);
  assert.equal(child.status().registered, true);
  assert.equal(child.permission, "ask");
});

test("report 调用父插件 reportAdapter 更新总览；close 后释放适配器", async () => {
  const { env, hub, child } = await setup();
  await child.report("online", "已连接", "小号（123）");
  assert.equal(hub.reports.length, 1);
  assert.deepEqual(hub.reports[0], {
    channel: "qq", account: "123456", adapterId: "hub-qq", name: "QQ（OneBot 11）",
    state: "online", detail: "已连接", identity: "小号（123）",
  });
  const status = child.status();
  assert.equal(status.state, "online");
  assert.equal(status.identity, "小号（123）");
  await env.dispose();
  assert.equal(env.handles[0].disposed, true);
});

test("账号级人格路由：固定人格写 adapter.persona；policy-changed 切回 active 重注册为 personaMode", async () => {
  const env = fakeContext();
  const hub = fakeHub();
  hub.accountPolicies.set("qq\0acc", policyFor({ persona: "work", permission: "full" }));
  const child = new ChannelChild(env.ctx, hub, {
    channel: "qq", name: "QQ（OneBot 11）", account: "acc", send: async () => {},
  });
  await child.start();
  assert.equal(env.registeredAdapters.length, 1);
  assert.equal(env.registeredAdapters[0].account, "acc");
  assert.equal(env.registeredAdapters[0].permission, "full");
  assert.equal(env.registeredAdapters[0].persona, "work");
  assert.equal("personaMode" in env.registeredAdapters[0], false, "固定人格不能同时带 personaMode");
  assert.equal(child.status().persona, "work");
  assert.ok(hub.policyCalls.length > 0 && hub.policyCalls.every((call) => call.channel === "qq" && call.account === "acc"));
  // 父插件把该账号切回跟随当前人格 → policy-changed 后重注册为 active
  hub.accountPolicies.set("qq\0acc", policyFor({ persona: "active", permission: "full" }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(env.registeredAdapters.length, 2);
  assert.equal(env.registeredAdapters[1].personaMode, "active");
  assert.equal("persona" in env.registeredAdapters[1], false);
  assert.equal(child.status().persona, "active");
  // 仅权限变化也会重注册；仅切换人格同样触发重注册
  hub.accountPolicies.set("qq\0acc", policyFor({ persona: "whale", permission: "off" }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(env.registeredAdapters.length, 3);
  assert.equal(env.registeredAdapters[2].persona, "whale");
  assert.equal(env.registeredAdapters[2].permission, "off");
  assert.equal(child.status().persona, "whale");
});

test("支持固定人格但宿主没有 active persona 能力时仍可注册；切到 active 才报错", async () => {
  const env = fakeContext();
  env.ctx.channels.supportsActivePersona = undefined;
  const hub = fakeHub();
  hub.accountPolicies.set("qq\0acc", policyFor({ persona: "work", permission: "ask" }));
  const child = new ChannelChild(env.ctx, hub, { channel: "qq", name: "QQ", account: "acc", send: async () => {} });
  await child.start();
  assert.equal(env.registeredAdapters.length, 1);
  assert.equal(env.registeredAdapters[0].persona, "work");
  hub.accountPolicies.set("qq\0acc", policyFor({ persona: "active", permission: "ask" }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(env.registeredAdapters.length, 1, "切到 active 失败，不注册");
  assert.match(child.status().lastError, /personaMode: active/);
});

test("缺少 active persona 能力时不注册并记录错误", async () => {
  const env = fakeContext();
  env.ctx.channels.supportsActivePersona = undefined;
  const hub = fakeHub();
  const child = new ChannelChild(env.ctx, hub, {
    channel: "qq", name: "QQ", account: "acc", send: async () => {},
  });
  await child.start();
  assert.equal(env.registeredAdapters.length, 0);
  assert.match(child.status().lastError, /personaMode: active/);
});

test("revoke 转发给父插件清理并记录事件；旧父插件无 revoke 时返回 false 不抛错", async () => {
  const { hub, child } = await setup();
  assert.equal(await child.revoke("m1", "g1"), true);
  assert.deepEqual(hub.revokeCalls, [{ channel: "qq", account: "123456", messageId: "m1", conversationId: "g1" }]);
  assert.equal(child.status().events[0].kind, "recall");
  assert.equal(await child.revoke("", "g1"), false);
  const legacy = fakeHub();
  delete (legacy as any).revoke;
  const env = fakeContext();
  const oldChild = new ChannelChild(env.ctx, legacy, { channel: "qq", name: "QQ", account: "acc", send: async () => {} });
  assert.equal(await oldChild.revoke("m1"), false);
});

test("prepareOutbound 透传长回复转图片 images（过滤空/超长项）并保留 imageApplied/imageError 标记", async () => {
  const { hub, child } = await setup();
  hub.prepareOutbound = async () => ({
    text: "",
    images: [
      { mime: "image/png", base64: "iVBORw0KGgo=", filename: "reply.png" },
      { mime: "image/png", base64: "" },
      { mime: "", base64: "AAAA" },
    ],
    imageApplied: true,
  });
  const plan = await child.prepareOutbound({ channel: "hub-qq", account: "123456", peer: "direct:1", sessionId: "s", text: "长文本", deliveryId: "d" } as any);
  assert.equal(plan.text, "");
  assert.equal(plan.imageApplied, true);
  assert.deepEqual(plan.images, [
    { mime: "image/png", base64: "iVBORw0KGgo=", filename: "reply.png" },
    { mime: "image/png", base64: "AAAA" },
  ]);
  hub.prepareOutbound = async () => ({ text: "回退文本", images: [], imageError: "渲染失败" });
  const fallback = await child.prepareOutbound({ channel: "hub-qq", account: "123456", peer: "direct:1", sessionId: "s", text: "长文本", deliveryId: "d" } as any);
  assert.equal(fallback.text, "回退文本");
  assert.equal(fallback.images, undefined);
  assert.equal(fallback.imageError, "渲染失败");
});

test("prepareOutbound 调用父插件 TTS 策略，保留 voice 字段；父插件异常回退原文", async () => {
  const { hub, child } = await setup();
  hub.prepareOutbound = async (input: any) => {
    hub.outboundCalls.push(input);
    return { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true };
  };
  const plan = await child.prepareOutbound({ channel: "hub-qq", account: "123456", peer: "direct:100", sessionId: "s", text: "原回复", deliveryId: "d" } as any);
  assert.deepEqual(plan, { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  assert.equal(hub.outboundCalls[0].channel, "qq");
  assert.equal(hub.outboundCalls[0].text, "原回复");
  assert.equal(hub.outboundCalls[0].sessionId, "s", "子插件应把宿主 sessionId 传给父插件以匹配 Agent 的逐条语音选择");
  hub.prepareOutbound = async () => { throw new Error("TTS 炸了"); };
  const fallback = await child.prepareOutbound({ channel: "hub-qq", account: "123456", peer: "direct:100", sessionId: "s", text: "原回复", deliveryId: "d" } as any);
  assert.deepEqual(fallback, { text: "原回复" });
});

test("私聊默认去掉 replyTo；群聊未标记 quote=false（@ 触发且 quoteOnMention 开启）保留引用，quote=false 直发，显式 plan.quote=true 保留引用", async () => {
  const base = {
    channel: "hub-qq", account: "123456", peer: "direct:200", sessionId: "s", text: "好", deliveryId: "d", replyTo: "77",
  };
  const stripped = outgoingMessageFor(base as any, { text: "好" });
  assert.equal("replyTo" in stripped, false, "私聊默认不引用");
  assert.equal(stripped.text, "好");
  assert.equal(stripped.deliveryId, "d", "其他字段保持不变");
  const kept = outgoingMessageFor(base as any, { text: "好", quote: true });
  assert.equal(kept.replyTo, "77", "Agent 显式要求引用时保留 replyTo");
  const group = outgoingMessageFor({ ...base, peer: "group:999:200" } as any, { text: "好" });
  assert.equal(group.replyTo, "77", "群聊未带 quote 计划（父插件只对 @ 触发不标记 quote=false）时保留引用");
  const groupNoQuote = outgoingMessageFor({ ...base, peer: "group:999:200" } as any, { text: "插话", quote: false });
  assert.equal("replyTo" in groupNoQuote, false, "群聊主动插话 quote=false 直发，不引用");
  const directQuote = outgoingMessageFor(base as any, { text: "引用", quote: true });
  assert.equal(directQuote.replyTo, "77", "Agent 显式 quote=true 时私聊保留引用");
  const noReply = { ...base } as any;
  delete noReply.replyTo;
  assert.deepEqual(outgoingMessageFor(noReply, { text: "好" }), noReply);

  const { hub, child } = await setup();
  hub.prepareOutbound = async () => ({ text: "好", quote: true });
  const plan = await child.prepareOutbound(base as any);
  assert.equal(plan.quote, true, "prepareOutbound 透传父插件 quote 标记");
});
