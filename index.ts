/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * WhaleLife「消息渠道中心」父插件。
 *
 * 参考 AstrBot 的渠道运行模式：平台适配与统一的消息处理流水线分开。
 * 子插件只做平台协议收发与原始消息/附件归一化；父插件统一处理：
 *   - 去重、白名单/黑名单、群聊 @ 触发、群历史回溯、关键词过滤、限频、权限档位；
 *   - 媒体：图片校验交给宿主多模态、音频交 ASR（zonos）转写、文本类文件解码为外部资料、视频占位；
 *   - 出站：按渠道 TTS 策略调用语音插件（zonos / voice）合成语音，子插件按平台能力发送。
 */
import {
  CHANNEL_IDS,
  HUB_EVENT_POLICY_CHANGED,
  HUB_SERVICE,
  type ChannelId,
  type HubApi,
} from "./shared/contract.ts";
import type { BaseContext, OptionalService } from "./shared/context.ts";
import { CONFIG_FILE, sanitizeSettings } from "./src/config.ts";
import { Hub, type HubMediaServices } from "./src/hub.ts";
import { registerHubPage } from "./src/page.ts";
import { registerTools } from "./src/tools.ts";

type ZonosService = {
  transcribe?: (input: { base64: string; mime?: string; filename?: string; language?: string }, options?: { signal?: AbortSignal }) => Promise<{ text?: string } | null>;
  synthesize?: (input: { text: string; voice?: string; language?: string }, options?: { signal?: AbortSignal }) => Promise<{ mime?: string; base64?: string } | null>;
};

type VoiceService = {
  synthesize?: (input: { text: string; voice?: string }, options?: { signal?: AbortSignal }) => Promise<{ mime?: string; base64?: string } | null>;
};

export async function apply(ctx: BaseContext): Promise<void> {
  let raw: unknown = {};
  try { raw = await ctx.config.read(CONFIG_FILE); }
  catch (error: any) { ctx.logger.warn("读取消息渠道中心配置失败，使用默认策略", { error: String(error?.message ?? error) }); }

  // 可选语音服务：zonos 同时可能提供 ASR 与 TTS；voice 作为 TTS 兜底。缺失或停用时退化为占位/纯文本。
  let zonos: ZonosService | null = null;
  let voice: VoiceService | null = null;
  const watch = <T>(name: string, set: (service: T | null) => void) => {
    if (typeof ctx.optional !== "function") return;
    try {
      ctx.optional<T>(name, (binding: OptionalService<T> | undefined) => { set(binding ? binding.service : null); });
    } catch (error: any) {
      ctx.logger.warn("订阅可选语音服务失败", { name, error: String(error?.message ?? error) });
    }
  };
  watch<ZonosService>("zonos", (service) => { zonos = service; });
  watch<VoiceService>("voice", (service) => { voice = service; });

  const media: HubMediaServices = {
    transcribe: async (input) => {
      const provider = zonos;
      if (!provider || typeof provider.transcribe !== "function") return null;
      try {
        const result = await provider.transcribe({
          base64: input.base64,
          ...(input.mime ? { mime: input.mime } : {}),
          ...(input.filename ? { filename: input.filename } : {}),
        }, { signal: ctx.signal });
        return typeof result?.text === "string" ? result.text : "";
      } catch (error: any) {
        ctx.logger.warn("ASR 服务调用失败，保留语音占位", { error: String(error?.message ?? error).slice(0, 200) });
        return null;
      }
    },
    synthesize: async (input) => {
      const text = String(input?.text ?? "").trim();
      if (!text) return null;
      let result: { mime?: string; base64?: string } | null | undefined;
      if (zonos && typeof zonos.synthesize === "function") {
        result = await zonos.synthesize({ text }, { signal: ctx.signal });
      } else if (voice && typeof voice.synthesize === "function") {
        result = await voice.synthesize({ text }, { signal: ctx.signal });
      } else {
        return null;
      }
      if (!result || typeof result.base64 !== "string" || !result.base64) return null;
      return { mime: typeof result.mime === "string" && result.mime ? result.mime : "audio/wav", base64: result.base64 };
    },
  };

  const hub = new Hub({
    settings: sanitizeSettings(raw),
    save: (settings) => ctx.config.save(CONFIG_FILE, settings),
    logger: ctx.logger,
    media,
    onPolicyChanged: (channels: ChannelId[]) => {
      try { ctx.emit(HUB_EVENT_POLICY_CHANGED, { channels }); }
      catch (error: any) { ctx.logger.warn("广播渠道策略变更失败", { error: String(error?.message ?? error) }); }
    },
  });

  const service: HubApi = {
    policy: async (channel, account) => hub.policy(channel, account),
    setChannelEnabled: async (input) => hub.setChannelEnabled(input),
    ingest: async (event) => hub.ingest(event),
    submit: async (input) => hub.submit(input),
    prepareOutbound: async (input) => hub.prepareOutbound(input),
    reportAdapter: async (report) => hub.reportAdapter(report),
    revoke: async (input) => hub.revoke(input),
    removeAdapter: async (input) => hub.removeAdapter(input),
    status: async () => hub.status(),
  };
  ctx.provide(HUB_SERVICE, service);
  registerHubPage(ctx, hub);
  registerTools(ctx, hub);
  ctx.logger.info("消息渠道中心已启动", { channels: [...CHANNEL_IDS], config: CONFIG_FILE });
}
