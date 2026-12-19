/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, sanitizePolicy } from "../src/config.ts";
import type { NormalizedEvent } from "../src/policy.ts";
import { ChannelRouter } from "../src/router.ts";

const NOW = 1_700_000_000_000;

function event(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    channel: "qq", account: "acc", kind: "group", conversationId: "g1", senderId: "u1",
    senderName: "小明", messageId: "m1", text: "大家好", mentioned: false, atMentioned: false, fromSelf: false,
    hasMedia: false, timestamp: NOW, ...overrides,
  };
}

function policy(overrides: Record<string, unknown> = {}) {
  return sanitizePolicy({
    ...DEFAULT_POLICY,
    activeInterjectEnabled: true,
    activeInterjectChance: 50,
    activeInterjectMinMessages: 2,
    activeInterjectCooldownSec: 30,
    activeInterjectUserCooldownSec: 120,
    ...overrides,
  });
}

test("Router 默认关闭：未 @ 消息不触发，关闭态清掉该群历史计数", () => {
  const router = new ChannelRouter({ now: () => NOW, random: () => 0 });
  const off = policy({ activeInterjectEnabled: false });
  const muted = router.evaluate(event(), off, "大家好");
  assert.deepEqual(muted, { action: "mute", reason: "disabled" });
  assert.deepEqual(router.stats(), {
    candidates: 1, triggered: 0, muted: 1, mutedBy: { disabled: 1 },
  });

  // 开启后先满足最少消息间隔；关闭一次会重置计数，重新开启从 0 开始。
  const on = policy();
  assert.deepEqual(router.evaluate(event({ messageId: "1" }), on, "第一条"), { action: "mute", reason: "min_messages" });
  assert.deepEqual(router.evaluate(event({ messageId: "2" }), off, "关闭"), { action: "mute", reason: "disabled" });
  assert.deepEqual(router.evaluate(event({ messageId: "3" }), on, "重新开始"), { action: "mute", reason: "min_messages" });
});

test("Router 闸门顺序：空内容 → 最少消息 → 同群冷却 → 同发送者冷却 → 概率；commit 重置间隔并记录冷却", () => {
  let clock = NOW;
  let dice = 0;
  const router = new ChannelRouter({ now: () => clock, random: () => dice });
  const p = policy();

  // 空文本且无媒体不计数
  assert.deepEqual(router.evaluate(event({ text: "   " }), p, "   "), { action: "mute", reason: "empty" });

  // 最少消息间隔 2：第一条静默，第二条可进入概率触发
  assert.deepEqual(router.evaluate(event({ messageId: "m1" }), p, "一"), { action: "mute", reason: "min_messages" });
  assert.deepEqual(router.evaluate(event({ messageId: "m2" }), p, "二"), { action: "trigger" });
  router.commit(event({ messageId: "m2" }));

  // commit 后计数清零，且 30 秒同群冷却生效
  assert.deepEqual(router.evaluate(event({ messageId: "m3" }), p, "三"), { action: "mute", reason: "min_messages" });
  assert.deepEqual(router.evaluate(event({ messageId: "m4" }), p, "四"), { action: "mute", reason: "cooldown" });

  // 同群冷却过后，同一发送者仍处于 120 秒用户冷却
  clock += 30_001;
  assert.deepEqual(router.evaluate(event({ messageId: "m5" }), p, "五"), { action: "mute", reason: "user_cooldown" });

  // 换发送者绕过用户冷却，但概率未命中则保持静默
  dice = 0.99;
  assert.deepEqual(router.evaluate(event({ messageId: "m6", senderId: "u2" }), p, "六"), { action: "mute", reason: "chance" });

  // 概率命中后触发并提交
  dice = 0;
  assert.deepEqual(router.evaluate(event({ messageId: "m7", senderId: "u2" }), p, "七"), { action: "trigger" });
  router.commit(event({ messageId: "m7", senderId: "u2" }));

  // 冷却为 0 时不受时间限制，仅保留消息间隔与概率闸门
  const quick = policy({ activeInterjectMinMessages: 0, activeInterjectChance: 100, activeInterjectCooldownSec: 0, activeInterjectUserCooldownSec: 0 });
  assert.deepEqual(router.evaluate(event({ messageId: "q1", senderId: "u3" }), quick, "立即"), { action: "trigger" });

  const stats = router.stats();
  assert.equal(stats.candidates, 9);
  assert.equal(stats.triggered, 2, "只有 commit 过的触发计入 triggered");
  assert.equal(stats.mutedBy.empty, 1);
  assert.equal(stats.mutedBy.min_messages, 2);
  assert.equal(stats.mutedBy.cooldown, 1);
  assert.equal(stats.mutedBy.user_cooldown, 1);
  assert.equal(stats.mutedBy.chance, 1);
  assert.equal(stats.muted, 6);
});
