/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ChannelChild } from "../shared/child-runtime.ts";
import { HUB_EVENT_POLICY_CHANGED, type ChannelPolicy } from "../shared/contract.ts";
import { DEFAULT_POLICY, sanitizePolicy } from "../src/config.ts";
import { fakeContext, fakeHub, policyFor } from "./helpers.ts";

async function setup(policyOverrides: Partial<ChannelPolicy> = {}, envOverrides: Record<string, any> = {}) {
  const env = fakeContext(envOverrides);
  const hub = fakeHub(policyOverrides);
  hub.policies.set("qq", policyFor(policyOverrides));
  const child = new ChannelChild(env.ctx, hub, {
    channel: "qq", name: "QQ（OneBot 11）", account: "123456", enabled: true,
    send: async () => {},
  });
  await child.start();
  const handle = env.handles[0];
  return { env, hub, child, handle };
}

function direct(messageId = "m1", conversationId = "100") {
  return { kind: "direct" as const, conversationId, senderId: "200", messageId, text: "你好", mentioned: false };
}

test("默认关闭：不调用宿主会话绑定，按独立会话派发", async () => {
  assert.equal(DEFAULT_POLICY.followCurrentSession, false);
  assert.equal(sanitizePolicy({}).followCurrentSession, false);
  assert.equal(sanitizePolicy({ followCurrentSession: "yes" }).followCurrentSession, false);
  const { child, handle } = await setup();
  assert.equal(child.status().followCurrentSession, false);
  assert.equal(child.status().binding.state, "off");
  const result = await child.deliver(direct());
  assert.equal(result.action, "dispatch");
  assert.equal(handle.bindCalls.length, 0);
  assert.equal(handle.rebindCalls.length, 0);
  assert.equal(handle.receiveCalls.length, 1);
  assert.equal(child.status().binding.state, "off");
});

test("开启后首条消息在 receive 前绑定到宿主当前会话，并保存绑定记录", async () => {
  const { env, child, handle } = await setup({ followCurrentSession: true, permission: "full" });
  assert.equal(child.status().followCurrentSession, true);
  assert.equal(child.status().binding.state, "waiting");
  const result = await child.deliver(direct());
  assert.equal(result.action, "dispatch");
  assert.deepEqual(handle.bindCalls, [{ peer: "direct:100", sessionId: "s1" }]);
  assert.equal(handle.routes.get("direct:100"), "s1");
  assert.equal(handle.rebindCalls.length, 0);
  assert.equal(handle.receiveCalls.length, 1);
  assert.equal((result as any).result.sessionId, "s1");
  const status = child.status();
  assert.equal(status.binding.state, "ready");
  assert.equal(status.binding.sessionId, "s1");
  const saved = Object.entries(env.savedConfig).filter(([name]) => name.startsWith("session-binding-"));
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0][1], { version: 1, sessionId: "s1" });
});

test("已有独立渠道会话时用 context 取得旧会话再显式 rebind 到当前会话", async () => {
  const { child, handle } = await setup({ followCurrentSession: true });
  handle.routes.set("direct:100", "ch_old");
  const result = await child.deliver(direct());
  assert.equal(result.action, "dispatch");
  assert.deepEqual(handle.bindCalls, [{ peer: "direct:100", sessionId: "s1" }]);
  assert.deepEqual(handle.contextCalls, ["direct:100"]);
  assert.deepEqual(handle.rebindCalls, [{ peer: "direct:100", expectedSessionId: "ch_old", sessionId: "s1" }]);
  assert.equal(handle.routes.get("direct:100"), "s1");
  assert.equal((result as any).result.sessionId, "s1");
});

test("原会话查询失败时用已保存的绑定记录兜底 rebind", async () => {
  const { env, child, handle } = await setup({ followCurrentSession: true });
  await child.deliver(direct("m1"));
  env.sessionStore.current = "s2";
  handle.context = async () => { throw new Error("上下文不可用"); };
  const result = await child.deliver(direct("m2"));
  assert.equal(result.action, "dispatch");
  assert.deepEqual(handle.rebindCalls.at(-1), { peer: "direct:100", expectedSessionId: "s1", sessionId: "s2" });
  assert.equal(handle.routes.get("direct:100"), "s2");
  assert.equal((result as any).result.sessionId, "s2");
  const saved = Object.values(env.savedConfig).find((value: any) => value && value.version === 1) as any;
  assert.equal(saved.sessionId, "s2");
});

test("Web 切换当前会话后：下一条消息重绑到新会话，后续同会话不再重复重绑", async () => {
  const { env, child, handle } = await setup({ followCurrentSession: true });
  await child.deliver(direct("m1"));
  env.sessionStore.current = "s2";
  const second = await child.deliver(direct("m2"));
  assert.equal(second.action, "dispatch");
  assert.equal((second as any).result.sessionId, "s2");
  assert.deepEqual(handle.rebindCalls, [{ peer: "direct:100", expectedSessionId: "s1", sessionId: "s2" }]);
  const third = await child.deliver(direct("m3"));
  assert.equal(third.action, "dispatch");
  assert.equal((third as any).result.sessionId, "s2");
  assert.equal(handle.rebindCalls.length, 1, "当前会话未变时不重复 rebind");
  assert.deepEqual(handle.bindCalls.map((call: { sessionId: string }) => call.sessionId), ["s1", "s2", "s2"]);
});

test("同一 peer 正在处理旧会话时当前会话切换：新消息被拒，不打断在途回复；结束后下一条再切换", async () => {
  const { env, child, handle } = await setup({ followCurrentSession: true });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const originalReceive = handle.receive.bind(handle);
  let calls = 0;
  handle.receive = async (message: any, options?: any) => {
    calls += 1;
    if (calls === 1) { enteredFirst(); await firstGate; }
    return originalReceive(message, options);
  };
  const first = child.deliver(direct("m1"));
  await firstEntered;
  assert.equal(calls, 1);
  env.sessionStore.current = "s2";
  const second = await child.deliver(direct("m2"));
  assert.equal(second.action, "drop");
  assert.equal((second as any).reason, "failed");
  assert.match((second as any).error, /正在处理当前消息/);
  assert.equal(calls, 1, "被拒的消息不得进入 receive");
  assert.equal(handle.receiveCalls.length, 0);
  assert.equal(child.status().counts.failed, 1);
  assert.equal(child.status().binding.state, "error");
  releaseFirst();
  const firstResult = await first;
  assert.equal(firstResult.action, "dispatch");
  assert.equal((firstResult as any).result.sessionId, "s1", "在途回复仍留在原会话");
  const third = await child.deliver(direct("m3"));
  assert.equal(third.action, "dispatch");
  assert.equal((third as any).result.sessionId, "s2");
  assert.deepEqual(handle.rebindCalls, [{ peer: "direct:100", expectedSessionId: "s1", sessionId: "s2" }]);
});

test("策略热切换：开启后下一条开始跟随，关闭后新 peer 不再绑定", async () => {
  const { env, hub, child, handle } = await setup({ followCurrentSession: false });
  await child.deliver(direct("m1", "100"));
  assert.equal(handle.bindCalls.length, 0);
  assert.equal(handle.routes.get("direct:100"), "ch_1");

  hub.policies.set("qq", policyFor({ followCurrentSession: true }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(child.status().followCurrentSession, true);
  assert.equal(child.status().binding.state, "waiting");
  const second = await child.deliver(direct("m2", "100"));
  assert.equal(second.action, "dispatch");
  assert.equal((second as any).result.sessionId, "s1");
  assert.deepEqual(handle.bindCalls, [{ peer: "direct:100", sessionId: "s1" }]);
  assert.deepEqual(handle.rebindCalls, [{ peer: "direct:100", expectedSessionId: "ch_1", sessionId: "s1" }]);

  hub.policies.set("qq", policyFor({ followCurrentSession: false }));
  await env.fire(HUB_EVENT_POLICY_CHANGED, { channels: ["qq"] });
  assert.equal(child.status().followCurrentSession, false);
  assert.equal(child.status().binding.state, "off");
  await child.deliver(direct("m3", "200"));
  assert.equal(handle.bindCalls.some((call: { peer: string }) => call.peer === "direct:200"), false, "关闭后新 peer 不再绑定当前会话");
  assert.equal(handle.routes.get("direct:200"), "ch_2");
});

test("宿主缺少 sessions.current 时明确报不支持且不派发", async () => {
  const { child, handle } = await setup({ followCurrentSession: true }, { sessions: undefined });
  assert.equal(child.status().binding.state, "unsupported");
  assert.match(child.status().binding.error, /sessions\.current/);
  const result = await child.deliver(direct());
  assert.equal(result.action, "drop");
  assert.equal((result as any).reason, "failed");
  assert.match((result as any).error, /不支持宿主会话接口/);
  assert.equal(handle.receiveCalls.length, 0);
  assert.equal(handle.bindCalls.length, 0);
  assert.equal(child.status().counts.failed, 1);
});

test("宿主句柄缺少 bind/rebind/context 时明确报不支持且不派发", async () => {
  const { child, handle } = await setup({ followCurrentSession: true });
  delete handle.rebind;
  const result = await child.deliver(direct());
  assert.equal(result.action, "drop");
  assert.match((result as any).error, /不支持渠道会话绑定接口/);
  assert.equal(handle.receiveCalls.length, 0);
  assert.equal(child.status().binding.state, "unsupported");
});

test("群聊 peer 同样按父插件生成的 peer 跟随当前会话", async () => {
  const { child, handle } = await setup({ followCurrentSession: true });
  const result = await child.deliver({
    kind: "group", conversationId: "888", senderId: "200", messageId: "g1", text: "机器人你好", mentioned: true, atMentioned: true,
  });
  assert.equal(result.action, "dispatch");
  const peer = handle.bindCalls[0].peer;
  assert.equal(peer.startsWith("group:888"), true);
  assert.deepEqual(handle.bindCalls, [{ peer, sessionId: "s1" }]);
  assert.equal(handle.receiveCalls[0].message.peer, peer);
});

test("账号级覆盖：只有勾选了跟随当前会话的账号生效，同渠道其他账号仍保持独立会话", async () => {
  const env = fakeContext();
  const hub = fakeHub({ followCurrentSession: false });
  hub.policies.set("qq", policyFor({ followCurrentSession: false }));
  hub.accountPolicies.set("qq\0acc-follow", policyFor({ followCurrentSession: true }));
  const make = async (account: string) => {
    const child = new ChannelChild(env.ctx, hub, { channel: "qq", name: "QQ（OneBot 11）", account, enabled: true, send: async () => {} });
    await child.start();
    return child;
  };
  const follow = await make("acc-follow");
  const own = await make("acc-own");
  const followHandle = env.handles[0];
  const ownHandle = env.handles[1];
  assert.equal(follow.status().followCurrentSession, true);
  assert.equal(own.status().followCurrentSession, false);
  assert.equal((await follow.deliver(direct("m1"))).action, "dispatch");
  assert.equal((await own.deliver(direct("m2"))).action, "dispatch");
  assert.deepEqual(followHandle.bindCalls, [{ peer: "direct:100", sessionId: "s1" }]);
  assert.equal(ownHandle.bindCalls.length, 0);
});

test("损坏的绑定记录被忽略且不阻断绑定", async () => {
  const { env, child, handle } = await setup({ followCurrentSession: true });
  handle.routes.set("direct:100", "ch_old");
  // 模拟旧记录损坏：先构造一次保存路径同名文件
  await child.deliver(direct("m1"));
  const [file] = Object.keys(env.savedConfig).filter((name) => name.startsWith("session-binding-"));
  assert.ok(file);
  env.savedConfig[file] = { version: 2, sessionId: 123 };
  env.sessionStore.current = "s2";
  handle.routes.set("direct:100", "ch_broken");
  const result = await child.deliver(direct("m2"));
  assert.equal(result.action, "dispatch");
  // 记录损坏被忽略后由 context 取到真实旧会话 ch_broken，再 rebind 到 s2
  assert.deepEqual(handle.rebindCalls.at(-1), { peer: "direct:100", expectedSessionId: "ch_broken", sessionId: "s2" });
  assert.deepEqual(env.savedConfig[file], { version: 1, sessionId: "s2" });
});
