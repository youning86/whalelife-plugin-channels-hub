/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { encodePngRgb, markdownToDisplayText, renderTextImages } from "../src/text-image.ts";

function parsePng(buffer: Buffer): { width: number; height: number; nonWhite: number } {
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG 签名");
  let offset = 8;
  let width = 0, height = 0;
  const idat: Buffer[] = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); }
    else if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 3 + 1;
  assert.equal(raw.length, stride * height);
  let nonWhite = 0;
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * stride], 0, "每行 filter=0");
    for (let x = 0; x < width; x += 1) {
      const at = y * stride + 1 + x * 3;
      if (raw[at] < 240 || raw[at + 1] < 240 || raw[at + 2] < 240) nonWhite += 1;
    }
  }
  return { width, height, nonWhite };
}

test("内置字体渲染中文/英文/数字为 PNG：尺寸、白色背景、文字像素存在", () => {
  const pages = renderTextImages("# 标题\n\n你好，Agent 回复超过阈值会转成图片 12345！\n第二行内容：验证中文换行与标点符号。");
  assert.equal(pages.length, 1);
  const info = parsePng(pages[0]);
  assert.equal(info.width, 640);
  assert.ok(info.height >= 150 && info.height < 600, "高度随行数变化：" + info.height);
  assert.ok(info.nonWhite > 1500, "应包含文字像素与顶部色条：" + info.nonWhite);
  assert.ok(pages[0].length > 5000 && pages[0].length < 400_000, "PNG 体积合理：" + pages[0].length);
});

test("自动换行：文本越长图片越高；空行保留；长文本按页高自动分页", () => {
  const short = parsePng(renderTextImages("第一行")[0]);
  const longer = parsePng(renderTextImages("第一行\n" + "很长的中文回复内容，用于验证自动换行与图片高度增长。".repeat(4))[0]);
  assert.ok(longer.height > short.height);
  // 多页：构造远超单页高度的行数
  const manyLines = Array.from({ length: 260 }, (_, i) => "第 " + (i + 1) + " 行：这是一段用于分页测试的文本。").join("\n");
  const pages = renderTextImages(manyLines, { maxPageHeight: 1200 });
  assert.ok(pages.length >= 2, "超长文本应分页：" + pages.length);
  for (const page of pages) {
    const info = parsePng(page);
    assert.equal(info.width, 640);
    assert.ok(info.height <= 1200, "每页高度不超过上限：" + info.height);
    assert.ok(info.nonWhite > 1000);
  }
});

test("Markdown 轻量清理：去掉标题/粗体/反引号标记与代码块围栏，保留正文与链接文本", () => {
  const cleaned = markdownToDisplayText("## 小标题\n**加粗** 与 `code` 和 [链接](https://example.com)\n```js\nconst a = 1;\n```\n- 项目一\n- 项目二");
  assert.equal(cleaned.includes("##"), false);
  assert.equal(cleaned.includes("**"), false);
  assert.equal(cleaned.includes("`"), false);
  assert.equal(cleaned.includes("```"), false);
  assert.ok(cleaned.includes("小标题"));
  assert.ok(cleaned.includes("加粗 与 code 和 链接（https://example.com）"));
  assert.ok(cleaned.includes("const a = 1;"));
  assert.ok(cleaned.includes("- 项目一"));
});

test("encodePngRgb 拒绝非法尺寸/缓冲区并生成有效 PNG", () => {
  assert.throws(() => encodePngRgb(0, 10, new Uint8Array(0)), /尺寸无效/);
  assert.throws(() => encodePngRgb(2, 2, new Uint8Array(3)), /长度不匹配/);
  const png = encodePngRgb(2, 1, Uint8Array.from([255, 0, 0, 0, 255, 0]));
  const info = parsePng(png);
  assert.deepEqual({ width: info.width, height: info.height }, { width: 2, height: 1 });
});
