/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 消息渠道 L2 Router：平台无关的触发/静默仲裁。
 * 当前阶段负责群聊未 @ 消息的主动插话闸门：
 *   默认关闭 → 最少消息间隔 → 同群冷却 → 同发送者冷却 → 概率。
 * 仅这里做纯内存判断，不调用模型、不发消息；所有耗时/LLM 能力仍由宿主负责。
 */
import type { ChannelPolicy, HubRouterStats } from "../shared/contract.ts";
import type { NormalizedEvent } from "./policy.ts";

export type RouterOptions = {
  now?: () => number;
  random?: () => number;
};

export type RouterMuteReason = "disabled" | "empty" | "min_messages" | "cooldown" | "user_cooldown" | "chance";

export type RouterDecision =
  | { action: "trigger" }
  | { action: "mute"; reason: RouterMuteReason };

const STATE_LIMIT = 5000;

function groupKey(event: Pick<NormalizedEvent, "channel" | "account" | "conversationId">): string {
  return event.channel + "\0" + event.account + "\0group:" + event.conversationId;
}

function userKey(event: Pick<NormalizedEvent, "channel" | "account" | "senderId">): string {
  return event.channel + "\0" + event.account + "\0" + event.senderId;
}

export class ChannelRouter {
  #now: () => number;
  #random: () => number;
  #groupMessages = new Map<string, number>();
  #groupLastAt = new Map<string, number>();
  #userLastAt = new Map<string, number>();
  #stats: HubRouterStats = { candidates: 0, triggered: 0, muted: 0, mutedBy: {} };

  constructor(options: RouterOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
  }

  #setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > STATE_LIMIT) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /**
   * 评估一条“已通过常规过滤、但群聊未 @ 机器人”的消息是否由主动插话放行。
   * 只有 evaluate 返回 trigger 并随后成功派发时，调用方才能调用 commit()，
   * 避免被限频/平台失败吞掉的消息占掉主动插话冷却。
   */
  evaluate(event: NormalizedEvent, policy: ChannelPolicy, cleanText: string): RouterDecision {
    const gKey = groupKey(event);
    const uKey = userKey(event);
    this.#stats.candidates += 1;

    let reason: RouterMuteReason | undefined;
    if (!policy.activeInterjectEnabled) {
      // 关闭时清掉该群的活跃状态，重新启用从干净状态开始。
      this.#groupMessages.delete(gKey);
      this.#groupLastAt.delete(gKey);
      this.#userLastAt.delete(uKey);
      reason = "disabled";
    } else if (!cleanText.trim() && !event.hasMedia) {
      reason = "empty";
    } else {
      const count = (this.#groupMessages.get(gKey) ?? 0) + 1;
      this.#setBounded(this.#groupMessages, gKey, count);
      if (count < policy.activeInterjectMinMessages) {
        reason = "min_messages";
      } else {
        const now = this.#now();
        const groupLast = this.#groupLastAt.get(gKey);
        if (policy.activeInterjectCooldownSec > 0 && groupLast !== undefined &&
            now - groupLast < policy.activeInterjectCooldownSec * 1000) {
          reason = "cooldown";
        } else {
          const userLast = this.#userLastAt.get(uKey);
          if (policy.activeInterjectUserCooldownSec > 0 && userLast !== undefined &&
              now - userLast < policy.activeInterjectUserCooldownSec * 1000) {
            reason = "user_cooldown";
          } else if (this.#random() * 100 >= policy.activeInterjectChance) {
            reason = "chance";
          } else {
            return { action: "trigger" };
          }
        }
      }
    }

    this.#stats.muted += 1;
    this.#stats.mutedBy[reason] = (this.#stats.mutedBy[reason] ?? 0) + 1;
    return { action: "mute", reason };
  }

  /** 策略保存后清空群计数/冷却状态，避免旧配置的频率状态影响新配置。 */
  reset(): void {
    this.#groupMessages.clear();
    this.#groupLastAt.clear();
    this.#userLastAt.clear();
  }

  /** 确认本次消息已经进入宿主派发后记录冷却与计数。 */
  commit(event: NormalizedEvent): void {
    const gKey = groupKey(event);
    const now = this.#now();
    this.#setBounded(this.#groupMessages, gKey, 0);
    this.#setBounded(this.#groupLastAt, gKey, now);
    this.#setBounded(this.#userLastAt, userKey(event), now);
    this.#stats.triggered += 1;
  }

  stats(): HubRouterStats {
    return {
      candidates: this.#stats.candidates,
      triggered: this.#stats.triggered,
      muted: this.#stats.muted,
      mutedBy: { ...this.#stats.mutedBy },
    };
  }
}
