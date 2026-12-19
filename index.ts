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
 *   - 媒体：图片校验交给宿主多模态、音频交 omni「听说读写」的「听」转写（支持远程多风格 + SILK 解码 + ffmpeg；不可用时缓存原文件路径）、文件和视频交 omni「读」处理（不可用时缓存原文件路径）；
 *   - 出站：按渠道 TTS 策略调用 omni「说」合成语音；omni 未启用/不可用时回退为文本（omni 是 zonos/voice 的上位替代品，不再兼容旧语音插件）；子插件按平台能力发送。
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
import type { ReadMediaResult } from "./src/media.ts";
import { MediaCache } from "./src/media-cache.ts";
import { IMAGE_LIMIT_BYTES, IMAGE_LIMIT_COUNT, toHubImage } from "./shared/media.ts";
import { registerHubPage } from "./src/page.ts";
import { registerTools } from "./src/tools.ts";

type AudioProvider = {
  transcribe?: (input: { base64: string; mime?: string; filename?: string; language?: string }, options?: { signal?: AbortSignal }) => Promise<{ text?: string } | null>;
  synthesize?: (input: { text: string; voice?: string; language?: string }, options?: { signal?: AbortSignal }) => Promise<{ mime?: string; base64?: string } | null>;
};

type OmniReadNative = {
  images?: Array<{ mime?: string; base64?: string; detail?: string }>;
  question?: string;
  transcript?: string;
};

type OmniReadResult = {
  text?: string;
  kind?: string;
  notes?: string[];
  audioError?: string;
  truncated?: boolean;
  transcript?: string;
  durationSeconds?: number;
  frames?: number;
  native?: OmniReadNative;
} | null;

/** 「听说读写」插件 via ctx.provide("omni") 暴露的音频/文件/视频处理能力（听=ASR，说=TTS，读=文件/视频/图片）。 */
type OmniService = AudioProvider & {
  read?: (input: { base64?: string; mime?: string; filename?: string; kind?: "video"; native?: boolean }, options?: { signal?: AbortSignal; native?: boolean }) => Promise<OmniReadResult>;
  featureEnabled?: (feature: string) => Promise<boolean>;
  getFeatures?: () => Promise<{ listen?: boolean; speak?: boolean; read?: boolean }>;
  workspaceRoot?: () => Promise<string>;
};

export async function apply(ctx: BaseContext, options: { mediaDir?: string } = {}): Promise<void> {
  let raw: unknown = {};
  try { raw = await ctx.config.read(CONFIG_FILE); }
  catch (error: any) { ctx.logger.warn("读取消息渠道中心配置失败，使用默认策略", { error: String(error?.message ?? error) }); }

  // 可选音频服务：「听说读写」omni（听=ASR、说=TTS、读=文件/视频/图片）是唯一提供者，也是旧 zonos / voice 插件的上位替代品。
  // omni 缺失或停用时：出站退化为纯文本，入站音频/文件/视频缓存原始文件路径；不阻塞文本聊天。
  let omni: OmniService | null = null;

  const omniFeatureEnabled = async (service: OmniService, feature: "listen" | "speak" | "read"): Promise<boolean> => {
    try {
      if (typeof service.featureEnabled === "function") return (await service.featureEnabled(feature)) !== false;
    } catch {
      return false;
    }
    return true;
  };
  const audioError = (error: unknown) => String((error as any)?.message ?? error).slice(0, 200);
  const mediaCache = new MediaCache({ ...(options.mediaDir ? { dir: options.mediaDir } : {}) });

  const transcribe: NonNullable<HubMediaServices["transcribe"]> = async (input) => {
    const payload = {
      base64: input.base64,
      ...(input.mime ? { mime: input.mime } : {}),
      ...(input.filename ? { filename: input.filename } : {}),
    };
    const currentOmni = omni;
    if (!currentOmni || typeof currentOmni.transcribe !== "function") return null;
    if (!(await omniFeatureEnabled(currentOmni, "listen"))) return null;
    try {
      const result = await currentOmni.transcribe(payload, { signal: ctx.signal });
      if (result && typeof result.text === "string" && result.text.trim()) return result.text;
      ctx.logger.warn("omni ASR 未返回文本，尝试缓存音频文件");
    } catch (error: any) {
      ctx.logger.warn("omni ASR 调用失败，尝试缓存音频文件", { error: audioError(error) });
    }
    return null;
  };

  const read: NonNullable<HubMediaServices["read"]> = async (input) => {
    const currentOmni = omni;
    if (!currentOmni || typeof currentOmni.read !== "function") throw new Error("未安装或未启用「听说读写」（omni）插件");
    if (!(await omniFeatureEnabled(currentOmni, "read"))) throw new Error("「听说读写」（omni）插件的「读」功能已禁用");
    try {
      const native = input.native === true;
      const result = await currentOmni.read({
        base64: input.base64,
        ...(input.mime ? { mime: input.mime } : {}),
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(native ? { native: true } : {}),
      }, { signal: ctx.signal, ...(native ? { native: true } : {}) });
      if (!result || typeof result !== "object") return null;
      const normalized: ReadMediaResult = {
        ...(typeof result.text === "string" ? { text: result.text } : {}),
        ...(typeof result.kind === "string" ? { kind: result.kind } : {}),
        ...(Array.isArray(result.notes) ? { notes: result.notes.filter((note): note is string => typeof note === "string").slice(0, 20) } : {}),
        ...(typeof result.audioError === "string" && result.audioError ? { audioError: result.audioError.slice(0, 300) } : {}),
        ...(result.truncated === true ? { truncated: true } : {}),
        ...(typeof result.transcript === "string" && result.transcript ? { transcript: result.transcript } : {}),
        ...(typeof result.durationSeconds === "number" && Number.isFinite(result.durationSeconds) ? { durationSeconds: result.durationSeconds } : {}),
        ...(typeof result.frames === "number" && Number.isFinite(result.frames) ? { frames: result.frames } : {}),
      };
      // 原生多模态：把 omni 抽帧的 base64 校验并转成宿主可接收的图片块，随本条消息交给主模型。
      const nativeImages = result.native && Array.isArray(result.native.images) ? result.native.images : [];
      if (nativeImages.length) {
        const frames: NonNullable<ReadMediaResult["images"]> = [];
        for (const raw of nativeImages) {
          if (frames.length >= IMAGE_LIMIT_COUNT) break;
          const mime = typeof raw?.mime === "string" ? raw.mime.trim().toLowerCase() : "";
          if (mime && !["image/png", "image/jpeg", "image/webp"].includes(mime)) continue;
          if (typeof raw?.base64 !== "string" || !raw.base64) continue;
          const frame = toHubImage(new Uint8Array(Buffer.from(raw.base64, "base64")), IMAGE_LIMIT_BYTES);
          if (!frame) continue;
          if (raw.detail === "low" || raw.detail === "high" || raw.detail === "auto") frame.detail = raw.detail;
          frames.push(frame);
        }
        if (frames.length) normalized.images = frames;
        if (!normalized.transcript && typeof result.native?.transcript === "string" && result.native.transcript) {
          normalized.transcript = result.native.transcript;
        }
      }
      return normalized;
    } catch (error: any) {
      throw new Error(String(error?.message ?? error).slice(0, 300));
    }
  };

  const synthesize: NonNullable<HubMediaServices["synthesize"]> = async (input) => {
    const text = String(input?.text ?? "").trim();
    if (!text) return null;
    const errors: string[] = [];
    const accept = (result: { mime?: string; base64?: string } | null | undefined) => {
      if (!result || typeof result.base64 !== "string" || !result.base64) return null;
      return { mime: typeof result.mime === "string" && result.mime ? result.mime : "audio/wav", base64: result.base64 };
    };
    const currentOmni = omni;
    if (!currentOmni || typeof currentOmni.synthesize !== "function" || !(await omniFeatureEnabled(currentOmni, "speak"))) return null;
    try {
      const result = await currentOmni.synthesize({ text }, { signal: ctx.signal });
      const accepted = accept(result);
      if (accepted) return accepted;
      errors.push("omni TTS 未返回音频");
    } catch (error: any) {
      errors.push("omni: " + audioError(error));
    }
    throw new Error(errors.join("；") || "TTS 服务未返回音频");
  };

  const media: HubMediaServices = {};
  // 只有当前确实存在可用方法时才把对应能力挂到 media 上，让 Hub 能区分「没有服务」与「调用失败」。
  const syncProviders = () => {
    media.transcribe = omni && typeof omni.transcribe === "function" ? transcribe : undefined;
    media.read = omni && typeof omni.read === "function" ? read : undefined;
    media.synthesize = omni && typeof omni.synthesize === "function" ? synthesize : undefined;
  };
  const watch = <T>(name: string, set: (service: T | null) => void) => {
    if (typeof ctx.optional !== "function") return;
    try {
      ctx.optional<T>(name, (binding: OptionalService<T> | undefined) => {
        set(binding ? binding.service : null);
        syncProviders();
      });
    } catch (error: any) {
      ctx.logger.warn("订阅可选音频服务失败", { name, error: String(error?.message ?? error) });
    }
  };
  watch<OmniService>("omni", (service) => { omni = service; });
  const syncCacheSettings = () => {
    const media = hub.settings.media;
    mediaCache.configure({
      ttlMs: Math.max(1, Math.round(Number(media.cacheRetentionDays) || 7)) * 24 * 60 * 60 * 1000,
      maxFileBytes: media.cacheMaxFileBytes,
    });
  };
  media.cache = async (input) => {
    syncCacheSettings();
    const saved = await mediaCache.save({
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
      ...(input.mime ? { mime: input.mime } : {}),
    });
    return { path: saved.path };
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
  // 启动时按当前设置同步缓存策略并清理过期/超量缓存。
  syncCacheSettings();
  void mediaCache.prune().catch(() => undefined);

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
  registerTools(ctx, hub, {
    workspaceRoot: async () => {
      try {
        const current = omni;
        if (current && typeof current.workspaceRoot === "function") {
          const root = await current.workspaceRoot();
          if (typeof root === "string" && root.trim()) return root;
        }
      } catch { /* 无 omni 工作区时由工具回退当前目录 */ }
      return null;
    },
  });
  ctx.logger.info("消息渠道中心已启动", { channels: [...CHANNEL_IDS], config: CONFIG_FILE });
}
