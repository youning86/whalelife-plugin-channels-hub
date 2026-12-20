/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { CHANNEL_IDS, type ChannelId } from "../shared/contract.ts";
import type { BaseContext } from "../shared/context.ts";
import { fetchBinary, IMAGE_LIMIT_BYTES, sniffImage, type FetchLike } from "../shared/media.ts";
import type { Hub } from "./hub.ts";

export type ToolOptions = {
  /** 解析相对图片路径的工作区（通常为 omni 工作区）；缺失时按当前目录解析。 */
  workspaceRoot?: () => Promise<string | null | undefined> | string | null | undefined;
  /** 测试可注入的 fetch（用于 url 图片来源）。 */
  fetch?: FetchLike;
};

function sessionChannel(value: unknown): ChannelId | null {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  return CHANNEL_IDS.find((channel) => raw === channel || raw === "hub-" + channel || raw === "channels-hub/" + channel) ?? null;
}

function channelSession(session: any): { channel: ChannelId; account: string; peer: string; sessionId: string } {
  const channel = sessionChannel(session?.channel);
  if (!channel) throw new Error("当前不在消息渠道会话中，无法操作渠道回复");
  return {
    channel,
    account: typeof session?.account === "string" ? session.account.trim().slice(0, 200) : "",
    peer: typeof session?.peer === "string" ? session.peer.trim().slice(0, 300) : "",
    sessionId: typeof session?.id === "string" ? session.id.trim().slice(0, 200) : "",
  };
}

function safeFilename(value: unknown, mime: string): string {
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  let name = typeof value === "string" ? value.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "" : "";
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (!name) return "image." + ext;
  name = name.slice(0, 120);
  if (!/\.[a-z0-9]{1,8}$/i.test(name)) name += "." + ext;
  return name;
}

async function resolveImagePath(raw: string, options: ToolOptions): Promise<string> {
  let workspace: string | null = null;
  try {
    const value = await options.workspaceRoot?.();
    if (typeof value === "string" && value.trim()) workspace = resolve(value.trim());
  } catch { /* 无工作区时回退当前目录 */ }
  if (isAbsolute(raw)) return raw;
  if (!workspace) return resolve(raw);
  const full = resolve(workspace, raw);
  if (full !== workspace && !full.startsWith(workspace + sep)) {
    throw new Error("相对路径不能超出 omni 工作区；如需读取其他位置请使用绝对路径");
  }
  return full;
}

async function loadLocalImage(rawPath: string, options: ToolOptions): Promise<{ bytes: Uint8Array; filename: string }> {
  const raw = rawPath.trim();
  if (!raw || raw.length > 2000 || raw.includes("\0")) throw new Error("图片路径无效");
  const full = await resolveImagePath(raw, options);
  let info;
  try { info = await stat(full); }
  catch { throw new Error("读取图片失败：文件不存在或无法访问（" + full + "）"); }
  if (!info.isFile()) throw new Error("不是有效的图片文件：" + full);
  if (info.size > IMAGE_LIMIT_BYTES) throw new Error("图片超过单张 4 MiB 上限（" + info.size + " 字节）");
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await readFile(full)); }
  catch { throw new Error("读取图片失败（" + full + "）"); }
  if (!bytes.length) throw new Error("图片文件为空");
  if (bytes.length > IMAGE_LIMIT_BYTES) throw new Error("图片超过单张 4 MiB 上限");
  return { bytes, filename: basename(full) };
}

async function loadUrlImage(rawUrl: string, options: ToolOptions): Promise<{ bytes: Uint8Array; filename: string }> {
  const url = rawUrl.trim();
  if (!url) throw new Error("图片地址为空");
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error("图片地址无效（仅支持 http/https）"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("图片地址仅支持 http/https");
  let bytes: Uint8Array | null;
  try {
    bytes = await fetchBinary(parsed.toString(), {
      maxBytes: IMAGE_LIMIT_BYTES,
      timeoutMs: 20000,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } catch { bytes = null; }
  if (!bytes || !bytes.length) throw new Error("下载图片失败（可能存在重定向、超过 4 MiB 或网络错误）");
  let name = "image";
  try { name = decodeURIComponent(basename(parsed.pathname)) || "image"; } catch { /* 保留默认名 */ }
  return { bytes, filename: name };
}

type ToolFailure = { ok: false; error: string };

/** 工具的预期错误统一转成失败回执，绝不向宿主抛出：宿主会把未捕获的工具异常视为插件故障并切割整个插件。 */
function toolFailure(error: unknown): ToolFailure {
  let message = "";
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else {
    try { message = JSON.stringify(error); } catch { message = String(error); }
  }
  message = String(message ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 500);
  return { ok: false, error: message || "工具调用失败" };
}

type RegisteredTool = {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  danger?: "safe" | "ask" | "full";
  run(args: any, session?: any): unknown | Promise<unknown>;
};

/** 注册工具并兜底捕获所有异常，返回 { ok:false, error } 而不是 throw。 */
function safeTool(ctx: BaseContext, tool: RegisteredTool): void {
  ctx.tools.register({
    ...tool,
    async run(args: any, session?: any) {
      try {
        return await tool.run(args, session);
      } catch (error) {
        return toolFailure(error);
      }
    },
  });
}

export function registerTools(ctx: BaseContext, hub: Hub, options: ToolOptions = {}): void {
  safeTool(ctx, {
    name: "channels_hub_status",
    description: "查看消息渠道中心当前各渠道的过滤/权限策略、子插件连接状态、收发统计与最近入站记录。",
    schema: {},
    danger: "safe",
    async run() {
      return await hub.status();
    },
  });
  safeTool(ctx, {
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
  safeTool(ctx, {
    name: "channels_hub_quote_reply",
    description: "让本条渠道回复引用/回复对方的原消息。默认情况下只有群聊中明确 @ 机器人触发、且当前渠道/账号策略勾选了「群聊被 @ 时引用原消息」（quoteOnMention=true）时才固定引用原消息；私聊、回复机器人/称呼机器人/未 @ 消息触发、关闭 quoteOnMention 的 @ 触发以及主动插话都直接发送、不引用。只有需要让这些默认不引用的回复明确引用/回复某条原消息时才调用本工具。只影响当前这一条回复，用后即消，10 分钟未消费自动失效。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    danger: "safe",
    async run(_args: any, session?: any) {
      const { channel, account, peer, sessionId } = channelSession(session);
      const policy = hub.policy(channel, account || undefined);
      if (!policy.enabled) throw new Error("当前渠道已停用，无法设置引用回复");
      hub.setReplyQuote({ sessionId, channel, account, peer });
      return {
        ok: true,
        quote: true,
        channel,
        ...(peer ? { peer } : {}),
        note: "本条回复将引用/回复对方的原消息。",
      };
    },
  });
  safeTool(ctx, {
    name: "channels_hub_mute",
    description: "暂时禁言当前群聊/频道：把本群屏蔽一段时间（默认使用当前渠道/账号策略里的「暂时禁言默认时长」，默认 15 分钟；也可在 minutes 参数临时指定 1–1440 分钟）。当管理员在本群明确 @ 机器人要求「闭嘴 / 安静 / 别说话 / 暂停本群」时，应立即调用本工具禁言当前群，随后可简短确认已禁言。禁言期间本群消息默认不触发：不回复、不调用模型、不触发主动插话、不下载附件，但消息正文仍正常记入群历史缓存条目，后续管理员 @ 机器人或禁言到期后可作上下文；唯一例外是管理员明确 @ 机器人的消息无视禁言照常放行（管理员 @ 其他群友或普通消息按普通消息处理，仍不触发）。仅管理员可调用，非管理员调用会被拒绝；到期自动恢复，无需再次调用。",
    schema: {
      type: "object",
      properties: {
        minutes: {
          type: "integer",
          minimum: 1,
          maximum: 1440,
          description: "可选：禁言时长（分钟，1–1440 的整数）；不填则使用当前渠道/账号策略里的暂时禁言默认时长（默认 15 分钟）",
        },
      },
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any, session?: any) {
      const { channel, account, peer } = channelSession(session);
      const sender = typeof session?.sender === "string" ? session.sender.trim().slice(0, 200) : "";
      let minutes: number | undefined;
      if (args?.minutes !== undefined && args?.minutes !== null && args?.minutes !== "") {
        const value = Number(args.minutes);
        if (!Number.isInteger(value) || value < 1 || value > 1440) throw new Error("minutes 必须是 1–1440 的整数（分钟）");
        minutes = value;
      }
      const muted = hub.muteGroup({
        channel, account, peer,
        ...(minutes !== undefined ? { minutes } : {}),
        by: sender,
      });
      return {
        ok: true,
        muted: true,
        ...muted,
        note: "本群已暂时禁言 " + muted.minutes + " 分钟（到期自动恢复）；禁言期间本群消息默认不触发（仍正常记入群历史缓存），但管理员明确 @ 机器人的消息无视禁言照常放行。",
      };
    },
  });
  safeTool(ctx, {
    name: "channels_hub_send_image",
    description: "把图片随本条渠道回复发送到当前会话（QQ/QQ 官方机器人/KOOK/飞书/Telegram/Discord）。支持本地路径（绝对路径，或相对 omni 工作区的路径）或 http/https 图片 URL；仅接受 PNG/JPEG/WebP，单张 ≤4 MiB、单条回复最多 16 张且合计 ≤16 MiB。一次只传一张，可多次调用累积；图片在本条回复前发送，最终回复文本作为配文继续发送；发送后即消费，10 分钟未发送自动失效。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "本地图片路径（绝对路径；相对路径按 omni 工作区解析）" },
        url: { type: "string", description: "http/https 图片地址（禁止重定向，20 秒超时）" },
      },
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any, session?: any) {
      const hasPath = typeof args?.path === "string" && args.path.trim().length > 0;
      const hasUrl = typeof args?.url === "string" && args.url.trim().length > 0;
      if (hasPath === hasUrl) throw new Error("path 和 url 必须且只能提供一个");
      const { channel, account, peer, sessionId } = channelSession(session);
      const policy = hub.policy(channel, account || undefined);
      if (!policy.enabled) throw new Error("当前渠道已停用，无法发送图片");
      const loaded = hasPath ? await loadLocalImage(args.path, options) : await loadUrlImage(args.url, options);
      const mime = sniffImage(loaded.bytes);
      if (!mime) throw new Error("不支持的图片格式（仅接受 PNG / JPEG / WebP）");
      const filename = safeFilename(loaded.filename, mime);
      const queued = hub.queueOutboundImage({
        image: { mime, base64: Buffer.from(loaded.bytes).toString("base64"), filename },
        bytes: loaded.bytes.length,
        sessionId, channel, account, peer,
      });
      return {
        ok: true,
        queued: queued.count,
        totalBytes: queued.bytes,
        mime,
        filename,
        bytes: loaded.bytes.length,
        channel,
        ...(peer ? { peer } : {}),
        note: "已加入本条回复的图片队列（共 " + queued.count + " 张）；图片会在本条文字回复前发送，最终回复文本作为配文一并发送。",
      };
    },
  });
}
