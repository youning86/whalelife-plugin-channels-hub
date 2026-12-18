/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 父插件与子插件共用的纯文本/peer 工具，无任何平台依赖。 */

export type ParsedPeer =
  | { kind: "direct"; conversationId: string }
  | { kind: "group"; conversationId: string; member: string };

/**
 * peer 约定（父插件统一生成，子插件只负责解析）：
 *   单聊：direct:<conversationId>
 *   群聊：group:<conversationId>        或
 *        group:<conversationId>:<senderId>（member 会话模式）
 */
export function parsePeer(peer: string): ParsedPeer | null {
  if (typeof peer !== "string" || !peer || peer.length > 300) return null;
  if (peer.startsWith("direct:")) {
    const conversationId = peer.slice("direct:".length);
    return conversationId && !conversationId.includes(":") ? { kind: "direct", conversationId } : null;
  }
  if (peer.startsWith("group:")) {
    const rest = peer.slice("group:".length);
    const at = rest.indexOf(":");
    if (at < 0) return rest ? { kind: "group", conversationId: rest, member: "" } : null;
    const conversationId = rest.slice(0, at);
    const member = rest.slice(at + 1);
    if (!conversationId || member.includes(":")) return null;
    return { kind: "group", conversationId, member };
  }
  return null;
}

/** 去掉模型复述出来的【历史来源 …】标注行（仅处理这一种格式）。 */
const MARKER_LINE = /^[ \t]*【历史来源 [^】\r\n]*】[ \t]*\r?$/u;
const LEADING_MARKER = /^[ \t]*【历史来源 [^】\r\n]*】[ \t]*/u;
export function stripSourceLabels(text: string): string {
  if (typeof text !== "string" || !text.includes("【历史来源 ")) return text;
  const kept = text.split("\n").filter((line) => !MARKER_LINE.test(line)).join("\n");
  return kept.replace(LEADING_MARKER, "");
}

/** 按 UTF-16 长度截断，不把代理对切成半个字符。 */
export function truncateText(text: string, maxChars: number): string {
  const value = String(text ?? "");
  if (!Number.isFinite(maxChars) || value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, Math.max(0, maxChars));
  let cut = Math.floor(maxChars);
  const code = value.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return value.slice(0, cut);
}

/** 去掉首尾空白并把连续三个以上换行压成两个；不改变正文内容。 */
export function tidyText(text: string): string {
  return String(text ?? "").replace(/\r\n?/g, "\n").trim();
}

// ── 入站文本统一清洗（父插件与子插件共用） ─────────────────────────────

/** 保留的语义占位词：不当作表情/卡片噪音删除。 */
const KEEP_PLACEHOLDERS = new Set([
  "语音", "视频", "图片", "文件", "位置", "链接", "音乐", "红包", "转账", "名片",
]);

/** 被引用正文前缀；父插件统一格式化为 `[引用内容（背景资料）：…]\n`。 */
export const QUOTE_PREFIX = "[引用内容（背景资料）：";

/**
 * 清洗平台入站正文中的纯噪音，避免它们进入关键词判定、群历史与模型上下文：
 *   - XML/JSON 卡片载荷（`<xml>…</xml>`、`<msg>…</msg>`、`<?xml …?>`）；
 *   - 原始 CQ 码（`[CQ:…]`）；
 *   - 撤回/系统提示占位与整行提示（`[撤回]`、`xx撤回了一条消息`、`[系统消息]`、`系统提示：…`）；
 *   - 表情码/短占位（`[表情]`、`[QQ表情：…]`、`[doge]`、`[卡片]` 等），保留 `[语音]`/`[视频]` 等语义占位；
 *   - 零宽字符、控制字符与多余空白。
 */
export function cleanInboundText(text: string): string {
  let value = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!value) return "";
  // 1) XML/JSON 卡片块与 XML 声明（非贪婪，跨行）。
  value = value
    .replace(/<\?xml[^>]*\?>/gi, "")
    .replace(/<(xml|msg|json|appmsg)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  // 2) 原始 CQ 码（兼容未解析的 raw_message 片段）。
  value = value.replace(/\[CQ:[a-zA-Z0-9_]+(?:,[^\]]*)?\]/g, "");
  // 3) 撤回提示：独立行整行移除；内联占位词直接移除。
  value = value
    .replace(/^[ \t]*(?:(?:"[^"\n]{1,40}"|[^:：\n]{1,24})[ \t]*)?(?:撤回了一条消息|消息已撤回|此消息已撤回|该消息已撤回)[ \t]*$/gm, "")
    .replace(/\[(?:消息)?已撤回\]|\[撤回\]|\[该消息已撤回\]/g, "")
    .replace(/This message was deleted\.?/gi, "");
  // 4) 系统消息/系统提示整行与占位词。
  value = value
    .replace(/^[ \t]*(?:\[系统消息\]|\[系统提示\]|【系统(?:消息|提示|通知)】|系统消息[：:]|系统提示[：:]|系统通知[：:])[^\n]*$/gm, "")
    .replace(/\[系统消息\]|\[系统提示\]/g, "");
  // 5) 表情/贴纸/卡片码：显式 QQ 表情与不在保留表中的短方括号占位。
  value = value
    .replace(/\[(?:QQ)?表情[：:][^\]]*\]/g, "")
    .replace(/\[([^\[\]\s:：]{1,8})\]/g, (whole, inner: string) => (KEEP_PLACEHOLDERS.has(inner) ? whole : ""));
  // 6) 控制字符、零宽字符与多余空白。
  value = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  return value.trim();
}

export type QuoteLike = { messageId?: string; text?: string; hasMedia?: boolean };

/** 统一格式化引用内容前缀（正文清洗并截断到 500 字；仅附件时显示 `[附件]`）。 */
export function formatQuoteBlock(quote: QuoteLike | undefined | null): string {
  if (!quote || typeof quote !== "object") return "";
  const text = cleanInboundText(typeof quote.text === "string" ? quote.text : "").replace(/\s+/g, " ").trim();
  const body = truncateText(text, 500) || (quote.hasMedia === true ? "[附件]" : "");
  return body ? QUOTE_PREFIX + body + "]\n" : "";
}

/**
 * 判断群聊正文开头是否在称呼机器人（`小号 你好` / `@小号，在吗`）。
 * 要求名称后是边界（空白、标点、结尾）或常见呼唤后续词，避免把 `小号角` 误判为叫机器人。
 */
export function isBotCalled(text: string, names: Array<string | undefined | null>): boolean {
  const value = String(text ?? "").replace(/^\s+/, "");
  if (!value) return false;
  const tail = "(?=$|[\\s,，.。!！?？:：;；、~～\\-—]|在吗|在不在|你好|您好|帮我|请问|能|可以|来|看|过来|呢|啊|呀|吧|哦)";
  for (const raw of names) {
    const name = String(raw ?? "").trim().replace(/^@+/, "");
    if (name.length < 2) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("^(?:@)?" + escaped + tail, "i").test(value)) return true;
  }
  return false;
}

/** 按平台单条消息上限切分文本；优先在换行处断开，其次空白处。 */
export function splitText(text: string, maxChars: number): string[] {
  const limit = Math.max(2, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = String(text ?? "");
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.6)) {
      const space = rest.lastIndexOf(" ", limit);
      cut = space >= Math.floor(limit * 0.6) ? space : limit;
    }
    if (cut <= 0) cut = limit;
    // 不把代理对切开。
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    const head = rest.slice(0, cut).replace(/\s+$/, "");
    if (head) chunks.push(head);
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  const tail = rest.replace(/\s+$/, "");
  if (tail) chunks.push(tail);
  return chunks;
}

/** 去掉控制字符（保留换行与制表符）并限制长度；用于日志和状态摘要。 */
export function safePreview(text: unknown, max = 80): string {
  return truncateText(
    String(text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim(),
    max,
  );
}
