/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * OneBot 11 协议层：消息段解析、事件归一化、动作响应、去重。
 *
 * 只做纯函数与纯数据，不碰网络与配置存储，便于隔离测试。协议细节按
 * OneBot 11 标准（onebot.dev）实现，兼容 SnowLuma 的 `message_format: array`
 * 与 `string` 两种下发格式。
 */

import { sharedVideoText } from "./inbound-share.ts";

export type Segment = { type: string; data: Record<string, unknown> };

/** 媒体段：URL 优先，没有 URL 时退回实现方给的 file（本地路径或 base64）。 */
export type MediaRef = { url: string; file: string };
export type FileRef = MediaRef & { name?: string; size?: number };

export type Incoming = {
  kind: "direct" | "group";
  /** 事件 ID，等价于 OneBot 的 message_id，用于去重与回复。 */
  eventId: string;
  userId: string;
  groupId: string;
  /** 群名片优先，其次昵称。 */
  nickname: string;
  /** 昵称；与 nickname 分开保留，便于宿主显示「群名片（昵称）」。 */
  card: string;
  text: string;
  images: MediaRef[];
  /** 被 @ 的 QQ 号（不含 @全体成员）；群聊里用来判断有没有叫自己。 */
  atQq: string[];
  /** 被引用(回复)的消息 ID；0/空表示没有引用。 */
  replyId: string;
  /** 被引用消息的发送者 QQ 号（部分 OneBot 实现在 reply 段附带；没有时为空）。 */
  replyQq: string;
  /** 语音消息的媒体引用（OneBot 的 record 段）。 */
  voices: MediaRef[];
  /** 视频消息的媒体引用（OneBot 的 video 段）；仅作原始引用交给父插件处理。 */
  videos: MediaRef[];
  /** 文件消息的引用（OneBot 的 file 段）；由父插件决定是否读取内容。 */
  files: FileRef[];
  /** 秒级时间戳；实现方没给时取本地时间。 */
  timestamp: number;
};

const CQ_UNESCAPE: Array<[RegExp, string]> = [
  [/&#91;/g, "["],
  [/&#93;/g, "]"],
  [/&#44;/g, ","],
  [/&amp;/g, "&"],
];

export function unescapeCq(value: string): string {
  let out = value;
  for (const [pattern, replacement] of CQ_UNESCAPE) out = out.replace(pattern, replacement);
  return out;
}

/** 解析 CQ 码字符串格式的 message（`message_format: string`）。 */
export function parseCqString(message: string): Segment[] {
  const segments: Segment[] = [];
  let index = 0;
  while (index < message.length) {
    const start = message.indexOf("[CQ:", index);
    if (start < 0) {
      segments.push({ type: "text", data: { text: unescapeCq(message.slice(index)) } });
      break;
    }
    if (start > index) segments.push({ type: "text", data: { text: unescapeCq(message.slice(index, start)) } });
    const end = message.indexOf("]", start);
    if (end < 0) {
      // 没有收尾的方括号：当成普通文本，避免吞字。
      segments.push({ type: "text", data: { text: unescapeCq(message.slice(start)) } });
      break;
    }
    const body = message.slice(start + 4, end);
    const comma = body.indexOf(",");
    const type = comma < 0 ? body : body.slice(0, comma);
    const data: Record<string, unknown> = {};
    if (comma >= 0) {
      for (const pair of body.slice(comma + 1).split(",")) {
        const equals = pair.indexOf("=");
        if (equals <= 0) continue;
        data[pair.slice(0, equals)] = unescapeCq(pair.slice(equals + 1));
      }
    }
    if (type) segments.push({ type: unescapeCq(type), data });
    index = end + 1;
  }
  return segments;
}

function isSegment(value: unknown): value is { type: unknown; data?: unknown } {
  return Boolean(value) && typeof value === "object" && typeof (value as any).type === "string";
}

/** 统一成段数组：数组原样校验，字符串按 CQ 码解析，其它返回空。 */
export function segmentsOf(message: unknown): Segment[] {
  if (Array.isArray(message)) {
    return message.filter(isSegment).map((item) => ({
      type: String(item.type),
      data: item.data && typeof item.data === "object" && !Array.isArray(item.data)
        ? item.data as Record<string, unknown>
        : {},
    }));
  }
  if (typeof message === "string") return parseCqString(message);
  return [];
}

function stringOf(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export type Described = { text: string; images: MediaRef[]; replyId: string; replyQq: string; atQq: string[]; voices: MediaRef[]; videos: MediaRef[]; files: FileRef[] };

const PLACEHOLDERS: Record<string, string> = {
  face: "[表情]",
  mface: "[表情]",
  record: "[语音]",
  video: "[视频]",
  file: "[文件]",
  forward: "[聊天记录]",
  json: "[卡片]",
  xml: "[卡片]",
  markdown: "[卡片]",
  poke: "",
  shake: "",
  dice: "[骰子]",
  rps: "[猜拳]",
};

// QQ 基础表情编号到名称；未知编号仍回退为 [表情]。
const FACES: Record<string, string> = {
  "0": "惊讶", "1": "撇嘴", "2": "色", "3": "发呆", "4": "得意", "5": "流泪", "6": "害羞", "7": "闭嘴", "8": "睡觉", "9": "大哭",
  "10": "尴尬", "11": "发怒", "12": "调皮", "13": "呲牙", "14": "微笑", "15": "难过", "16": "酷", "18": "抓狂", "19": "吐",
  "20": "偷笑", "21": "可爱", "22": "白眼", "23": "傲慢", "24": "饥饿", "25": "困", "26": "惊恐", "27": "流汗", "28": "憨笑",
  "29": "悠闲", "30": "奋斗", "31": "咒骂", "32": "疑问", "33": "嘘", "34": "晕", "35": "折磨", "36": "衰", "37": "骷髅",
  "38": "敲打", "39": "再见", "49": "拥抱", "53": "蛋糕", "59": "便便", "60": "咖啡", "63": "玫瑰", "64": "凋谢",
  "66": "爱心", "67": "心碎", "74": "太阳", "75": "月亮", "76": "赞", "77": "踩", "78": "握手", "79": "胜利",
  "96": "冷汗", "97": "擦汗", "98": "抠鼻", "99": "鼓掌", "100": "糗大了", "101": "坏笑", "102": "左哼哼", "103": "右哼哼",
  "104": "哈欠", "105": "鄙视", "106": "委屈", "107": "快哭了", "109": "左亲亲", "110": "吓", "111": "可怜",
  "144": "喝彩", "146": "爆筋", "171": "茶", "172": "眨眼睛", "173": "泪奔", "174": "无奈", "175": "卖萌",
  "178": "斜眼笑", "180": "惊喜", "181": "骚扰", "182": "笑哭", "183": "我最美", "201": "点赞", "212": "托腮",
};

export function faceText(data: Record<string, unknown>): string {
  const id = typeof data.id === "number" || typeof data.id === "string" ? String(data.id) : "";
  const label = typeof data.text === "string" ? data.text : typeof data.summary === "string" ? data.summary : FACES[id];
  return label ? "[QQ表情：" + label.slice(0, 100) + "]" : PLACEHOLDERS.face;
}

/** 消息段 → 正文 + 图片 + 被回复的消息 ID。宿主只吃文本与图片，其余段变成占位词。 */
export function describeSegments(segments: Segment[]): Described {
  let text = "";
  let replyId = "";
  let replyQq = "";
  const images: MediaRef[] = [];
  const atQq: string[] = [];
  const voices: MediaRef[] = [];
  const videos: MediaRef[] = [];
  const files: FileRef[] = [];
  for (const segment of segments) {
    const data = segment.data;
    switch (segment.type) {
      case "text":
        text += stringOf(data.text, 20000);
        break;
      case "at": {
        const qq = stringOf(data.qq, 32);
        const name = stringOf(data.name, 64);
        if (qq === "all") text += "@全体成员";
        else if (name) text += "@" + name;
        else if (qq) text += "@" + qq;
        if (qq && qq !== "all") atQq.push(qq);
        break;
      }
      case "image":
      case "mface": {
        const url = stringOf(data.url, 2000);
        const file = stringOf(data.file ?? data.file_id, 4_000_000);
        if (url || file) images.push({ url, file });
        else if (segment.type === "mface") text += PLACEHOLDERS.mface;
        break;
      }
      case "reply":
        replyId = stringOf(data.id, 64);
        replyQq = stringOf(data.qq ?? data.user_id, 32);
        break;
      case "record": {
        // 语音段只把原始引用交给父插件；是否转写/占位由父插件决定。
        const url = stringOf(data.url, 2000);
        const file = stringOf(data.file ?? data.file_id, 4_000_000);
        if (url || file) voices.push({ url, file });
        else text += PLACEHOLDERS.record;
        break;
      }
      case "video": {
        const url = stringOf(data.url, 2000);
        const file = stringOf(data.file ?? data.file_id, 4_000_000);
        if (url || file) videos.push({ url, file });
        else text += PLACEHOLDERS.video;
        break;
      }
      case "file": {
        const url = stringOf(data.url, 2000);
        const file = stringOf(data.file ?? data.file_id, 4_000_000);
        const name = stringOf(data.name ?? data.file_name ?? data.file, 200);
        const size = Number(data.file_size ?? data.size);
        if (url || file) files.push({ url, file, ...(name ? { name } : {}), ...(Number.isFinite(size) && size > 0 ? { size } : {}) });
        else text += PLACEHOLDERS.file;
        break;
      }
      case "face":
        text += faceText(data);
        break;
      case "json":
      case "share": {
        // 已知 B 站卡片只提取规范化链接和标题；未知卡片保持占位词，不透传原始 ARK。
        text += sharedVideoText(segment.type, data) ?? PLACEHOLDERS[segment.type] ?? "";
        break;
      }
      default:
        text += PLACEHOLDERS[segment.type] ?? "";
        break;
    }
  }
  return { text, images, replyId, replyQq, atQq, voices, videos, files };
}

function idOf(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 64);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

export type NormalizeOptions = {
  /** 登录账号；用于识别自己的消息，避免自问自答。 */
  selfId?: string;
  /** 是否接收自己发出的消息（`message_sent`）。默认不接收。 */
  reportSelf?: boolean;
  /** 缺时间戳时的兜底。 */
  now?: () => number;
};

/** 把 OneBot 事件收敛成统一入站消息；不是消息事件、或是自己发的事件时返回 null。 */
export function normalizeEvent(raw: unknown, options: NormalizeOptions = {}): Incoming | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as Record<string, any>;
  const postType = stringOf(event.post_type, 32);
  const sent = postType === "message_sent";
  if (postType !== "message" && !sent) return null;
  if (sent && !options.reportSelf) return null;
  const messageType = stringOf(event.message_type, 16);
  if (messageType !== "private" && messageType !== "group") return null;

  const userId = idOf(event.user_id) || idOf(event.sender?.user_id);
  const eventId = idOf(event.message_id) || idOf(event.real_id);
  if (!userId || !eventId) return null;
  if (options.selfId && userId === options.selfId && !sent) return null;

  const groupId = idOf(event.group_id);
  if (messageType === "group" && !groupId) return null;

  const described = describeSegments(segmentsOf(event.message));
  // 有些实现只在 raw_message（CQ 串）里保留 @ 目标，或者把无法解析的目标写成 qq=all；
  // 从原始串里再捞一遍数字 qq，作为 @ 判定的兜底。
  const rawAt = typeof event.raw_message === "string"
    ? [...event.raw_message.matchAll(/\[CQ:at,[^\]]*qq=(\d{1,20})/g)].map((match) => match[1])
    : [];
  for (const qq of rawAt) if (!described.atQq.includes(qq)) described.atQq.push(qq);
  const time = Number(event.time);
  return {
    kind: messageType === "group" ? "group" : "direct",
    eventId,
    userId,
    groupId,
    nickname: stringOf(event.sender?.card, 100) || stringOf(event.sender?.nickname, 100),
    card: stringOf(event.sender?.nickname, 100),
    text: described.text,
    images: described.images,
    atQq: described.atQq,
    replyId: described.replyId,
    replyQq: described.replyQq,
    voices: described.voices,
    videos: described.videos,
    files: described.files,
    timestamp: Number.isFinite(time) && time > 0 ? time : Math.floor((options.now ?? Date.now)() / 1000),
  };
}

/** 只有表情/骰子/猜拳这类占位词的正文不算内容，不值得占用一轮对话。 */
const NOISE_ONLY = /\[(?:表情|骰子|猜拳|QQ表情：[^\]]*)\]/g;

export function hasContent(text: string): boolean {
  return text.replace(NOISE_ONLY, "").trim().length > 0;
}

/** 文本消息段；空文本不产出段，避免发出空消息。 */
export function textSegment(text: string): Segment {
  return { type: "text", data: { text } };
}

/** 图片段：URL 直接给 file，data URL 转成 OneBot 的 base64 形式。 */
export function imageSegment(fileOrUrl: string): Segment {
  const value = fileOrUrl.trim();
  const base64 = /^data:([\w/+.-]+);base64,(.*)$/is.exec(value);
  if (base64) return { type: "image", data: { file: "base64://" + base64[2] } };
  return { type: "image", data: { file: value, url: /^https?:\/\//i.test(value) ? value : undefined } };
}

/** 语音段：QQ 接受 mp3/wav（实测）；base64 走 OneBot 的 `base64://` 写法。 */
export function recordSegment(fileOrUrl: string): Segment {
  const value = fileOrUrl.trim();
  const base64 = /^data:([\w/+.-]+);base64,(.*)$/is.exec(value);
  if (base64) return { type: "record", data: { file: "base64://" + base64[2] } };
  return { type: "record", data: { file: value } };
}

/** 平台会重复推送同一条事件；按事件 ID 做有界去重。 */
export class Dedupe {
  #seen = new Map<string, number>();
  #limit: number;
  #now: () => number;

  constructor(limit = 1000, now: () => number = Date.now) {
    this.#limit = limit;
    this.#now = now;
  }

  /** 首次出现返回 true；重复返回 false。 */
  first(id: string): boolean {
    if (!id) return true;
    if (this.#seen.has(id)) return false;
    this.#seen.set(id, this.#now());
    if (this.#seen.size > this.#limit) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    return true;
  }

  get size(): number { return this.#seen.size; }
}

/** 实现方明确拒绝一个动作（收到了 `status: failed` 的响应）。 */
export class OneBotActionError extends Error {
  readonly action: string;
  readonly retcode: number;
  readonly status: string;
  readonly wording: string;
  constructor(action: string, payload: { status?: unknown; retcode?: unknown; message?: unknown; wording?: unknown }) {
    const wording = stringOf(payload.wording, 200) || stringOf(payload.message, 200);
    super(action + " 失败（retcode " + String(payload.retcode ?? "?") + "）" + (wording ? "：" + wording : ""));
    this.name = "OneBotActionError";
    this.action = action;
    this.retcode = Number(payload.retcode ?? -1);
    this.status = stringOf(payload.status, 16) || "failed";
    this.wording = wording;
  }
}

/** 没有拿到响应（连接断开、超时、心跳掉线）：结果未知，不能自动重发。 */
export class OneBotLinkError extends Error {
  /** true：动作根本没发出去（未连接、发送瞬间抛错），可以确定没送达；false：已发出但结果未知。 */
  readonly definite: boolean;
  constructor(message: string, definite = false) {
    super(message);
    this.name = "OneBotLinkError";
    this.definite = definite;
  }
}

/** 动作响应是否成功：`status: ok` 且 retcode 为 0。 */
export function responseOk(payload: any): boolean {
  if (!payload || typeof payload !== "object") return false;
  if (payload.status !== "ok") return false;
  return payload.retcode === 0 || payload.retcode === undefined;
}
