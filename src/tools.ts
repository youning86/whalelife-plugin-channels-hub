/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { CHANNEL_IDS, type ChannelId } from "../shared/contract.ts";
import type { BaseContext } from "../shared/context.ts";
import type { Hub } from "./hub.ts";

function sessionChannel(value: unknown): ChannelId | null {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  return CHANNEL_IDS.find((channel) => raw === channel || raw === "hub-" + channel || raw === "channels-hub/" + channel) ?? null;
}

export function registerTools(ctx: BaseContext, hub: Hub): void {
  ctx.tools.register({
    name: "channels_hub_status",
    description: "查看消息渠道中心当前各渠道的过滤/权限策略、子插件连接状态、收发统计与最近入站记录。",
    schema: {},
    danger: "safe",
    async run() {
      return await hub.status();
    },
  });
  ctx.tools.register({
    name: "channels_hub_reply_mode",
    description: "选择本条渠道回复的发送方式（仅在渠道/账号策略的「语音回复」为「自主选择」时生效）：mode=voice 把本条回复合成语音发送（TTS 不可用或合成失败会自动回退为纯文本）；mode=text 按纯文本发送。默认 text；只影响当前这一条回复，处理完即消费。",
    schema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["text", "voice"],
          description: "text=文字回复；voice=语音回复（合成失败自动回退文字）",
        },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any, session?: any) {
      const mode = args?.mode === "voice" ? "voice" : args?.mode === "text" ? "text" : null;
      if (!mode) throw new Error("mode 只支持 text 或 voice");
      const channel = sessionChannel(session?.channel);
      if (!channel) throw new Error("当前不在消息渠道会话中，无法设置回复方式");
      const account = typeof session?.account === "string" ? session.account.trim().slice(0, 200) : "";
      const peer = typeof session?.peer === "string" ? session.peer.trim().slice(0, 300) : "";
      const sessionId = typeof session?.id === "string" ? session.id.trim().slice(0, 200) : "";
      const policy = hub.policy(channel, account || undefined);
      if (policy.ttsMode !== "auto") {
        throw new Error("当前渠道/账号的语音回复策略不是「自主选择（auto）」，请按渠道策略发送");
      }
      hub.setReplyMode({ mode, sessionId, channel, account, peer });
      return {
        ok: true,
        mode,
        channel,
        account,
        ...(peer ? { peer } : {}),
        note: mode === "voice"
          ? "本条回复将合成语音发送；若 TTS 不可用或合成失败会自动回退为纯文本。"
          : "本条回复将以纯文本发送。",
      };
    },
  });
}
