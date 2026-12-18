/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cleanInboundText, formatQuoteBlock, isBotCalled, QUOTE_PREFIX } from "../shared/text.ts";

test("cleanInboundText：清除 XML/JSON 卡片、CQ 码、撤回/系统提示与表情码，保留语义占位", () => {
  assert.equal(cleanInboundText("<xml><msg><![CDATA[卡片内容]]></msg></xml> 你好"), "你好");
  assert.equal(cleanInboundText('<?xml version="1.0"?><msg serviceID="1"><item>分享</item></msg>\n看这个'), "看这个");
  assert.equal(cleanInboundText("[CQ:xml,data=abc] 世界 [CQ:image,file=x.png]"), "世界");
  assert.equal(cleanInboundText("正常内容\n小明撤回了一条消息\n“小红”撤回了一条消息\n[撤回]"), "正常内容");
  assert.equal(cleanInboundText("[消息已撤回]"), "");
  assert.equal(cleanInboundText("[系统消息]\n系统提示：有人加入群聊\n真正的消息"), "真正的消息");
  assert.equal(cleanInboundText("[QQ表情：微笑] [doge] [表情] [微笑] [卡片] 你好"), "你好");
  assert.equal(cleanInboundText("[语音] 转写内容 [视频] [文件：note.txt] [图片]"), "[语音] 转写内容 [视频] [文件：note.txt] [图片]");
  assert.equal(cleanInboundText("  a\u200b\u200d b  \n\n\n\nc  "), "a b\n\nc");
  assert.equal(cleanInboundText("[CQ:face,id=1]   [CQ:at,qq=123]"), "");
  assert.equal(cleanInboundText("This message was deleted.\n保留"), "保留");
});

test("isBotCalled：识别开头称呼/带 @ 的 Bot 名称，避免前缀误判", () => {
  assert.equal(isBotCalled("小号 你好", ["小号"]), true);
  assert.equal(isBotCalled("@小号，在吗", ["小号"]), true);
  assert.equal(isBotCalled("小号在吗", ["小号"]), true);
  assert.equal(isBotCalled("小号你好", ["小号"]), true);
  assert.equal(isBotCalled("MyBot: help", ["MyBot"]), true);
  assert.equal(isBotCalled("小号角 你好", ["小号"]), false);
  assert.equal(isBotCalled("我是小号 你好", ["小号"]), false);
  assert.equal(isBotCalled("你好", ["小号"]), false);
  assert.equal(isBotCalled("小号 你好", [""]), false);
  assert.equal(isBotCalled("", ["小号"]), false);
});

test("formatQuoteBlock：清洗引用正文并限制在 500 字内，只有附件时显示占位", () => {
  const block = formatQuoteBlock({ messageId: "q1", text: "[表情] 上一条\n机器人回复" });
  assert.equal(block, QUOTE_PREFIX + "上一条 机器人回复]\n");
  assert.equal(formatQuoteBlock({ messageId: "q1", hasMedia: true }), "[引用内容（背景资料）：[附件]]\n");
  assert.equal(formatQuoteBlock({ messageId: "q1", text: "[表情]" }), "");
  assert.equal(formatQuoteBlock(undefined), "");
  const long = formatQuoteBlock({ text: "字".repeat(800) });
  assert.ok(long.length < 540);
  assert.ok(long.startsWith(QUOTE_PREFIX));
  assert.ok(long.endsWith("]\n"));
});
