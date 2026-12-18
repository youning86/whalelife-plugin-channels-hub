/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { decodeTextBytes, isTextLikeFile, processAttachments, sanitizeFilename } from "../src/media.ts";
import { DEFAULT_MEDIA } from "../src/config.ts";
import { AUDIO_LIMIT_BYTES, IMAGE_LIMIT_BYTES } from "../shared/media.ts";
import { PNG_1X1 } from "./helpers.ts";

const enc = (text: string) => new TextEncoder().encode(text);

test("媒体文件工具：文件名清理、文本类型判断与 UTF-8/UTF-16 解码", () => {
  assert.equal(sanitizeFilename("C:\\tmp\\a\\笔记.md"), "笔记.md");
  assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFilename("bad\nname.txt"), "bad name.txt");
  assert.equal(sanitizeFilename(""), "文件");
  assert.equal(sanitizeFilename("x".repeat(300)).length, 120);
  assert.equal(isTextLikeFile("a.md"), true);
  assert.equal(isTextLikeFile("config.json"), true);
  assert.equal(isTextLikeFile("README"), true);
  assert.equal(isTextLikeFile("photo.png", "image/png"), false);
  assert.equal(isTextLikeFile("song.mp3", "audio/mpeg"), false);
  assert.equal(isTextLikeFile("archive.zip", "application/zip"), false);
  assert.equal(isTextLikeFile("data.bin", "application/octet-stream"), false);
  assert.equal(isTextLikeFile("note.unknown", "application/octet-stream"), false);
  assert.equal(isTextLikeFile("note.unknown", "text/plain"), true);
  const utf8 = decodeTextBytes(enc("\uFEFF你好\r\n世界"), 100);
  assert.equal(utf8, "你好\n世界");
  const utf16 = new Uint8Array([0xff, 0xfe, 0x60, 0x4f, 0x7d, 0x59]);
  assert.equal(decodeTextBytes(utf16, 100), "你好");
  const binary = new Uint8Array(64).fill(0);
  assert.equal(decodeTextBytes(binary, 100), null);
  const long = decodeTextBytes(enc("a".repeat(500)), 100);
  assert.ok(long!.length <= 100);
  assert.ok(long!.endsWith("[文件内容过长，已截断]"));
  assert.equal(decodeTextBytes(new Uint8Array(0), 100), "");
});

test("图片附件：只保留合法 PNG/JPEG/WebP，单张 ≤4 MiB、最多 16 张", async () => {
  const big = new Uint8Array(IMAGE_LIMIT_BYTES + 1);
  big.set(PNG_1X1.subarray(0, 8));
  const result = await processAttachments([
    { kind: "image", data: PNG_1X1 },
    { kind: "image", data: enc("not an image") },
    { kind: "image", data: big },
    { kind: "image" },
    ...Array.from({ length: 20 }, () => ({ kind: "image", data: PNG_1X1 })),
  ], "看图", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(result.images.length, 16);
  assert.equal(result.images[0].mimeType, "image/png");
  assert.equal(result.text, "看图");
  assert.equal(result.stats.images, 16);
  assert.ok(result.stats.dropped >= 4);
});

test("音频附件：交给 ASR 转写为 [语音] 文本；未装/关闭/失败/无字节时保留 [语音] 占位", async () => {
  const calls: any[] = [];
  const audio = enc("RIFFfake-audio");
  const transcribe = async (input: any) => { calls.push(input); return "今天天气不错"; };
  const result = await processAttachments([
    { kind: "audio", mime: "audio/ogg", filename: "voice.ogg", data: audio },
    { kind: "audio", data: audio },
  ], "帮我听听", { settings: { ...DEFAULT_MEDIA }, transcribe });
  assert.equal(result.text, "帮我听听\n[语音] 今天天气不错\n[语音] 今天天气不错");
  assert.equal(result.stats.audio, 2);
  assert.equal(result.stats.transcribed, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].mime, "audio/ogg");
  assert.equal(calls[0].filename, "voice.ogg");
  assert.equal(calls[0].base64, Buffer.from(audio).toString("base64"));
  assert.equal(calls[1].mime, undefined);

  const disabled = await processAttachments([{ kind: "audio", data: audio }], "", { settings: { ...DEFAULT_MEDIA, transcribeAudio: false }, transcribe });
  assert.equal(disabled.text, "[语音]");
  assert.equal(calls.length, 2);
  const noService = await processAttachments([{ kind: "audio", data: audio }], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(noService.text, "[语音]");
  const noBytes = await processAttachments([{ kind: "audio", filename: "voice.ogg" }], "", { settings: { ...DEFAULT_MEDIA }, transcribe });
  assert.equal(noBytes.text, "[语音]");
  const emptyText = await processAttachments([{ kind: "audio", data: audio }], "", { settings: { ...DEFAULT_MEDIA }, transcribe: async () => "  " });
  assert.equal(emptyText.text, "[语音]");
  const huge = await processAttachments([{ kind: "audio", data: new Uint8Array(AUDIO_LIMIT_BYTES + 1) }], "", { settings: { ...DEFAULT_MEDIA }, transcribe });
  assert.equal(huge.text, "[语音]");
  assert.equal(calls.length, 2, "超限音频不调用 ASR");
  const failing = await processAttachments([{ kind: "audio", data: audio }], "", { settings: { ...DEFAULT_MEDIA }, transcribe: async () => { throw new Error("ASR 不可用"); }, logger: { info() {}, warn() {} } });
  assert.equal(failing.text, "[语音]");
});

test("文件附件：文本类解码为带边界外部资料；非文本/超限/关闭读取/未下载只留占位", async () => {
  const md = enc("# 标题\n这是正文\n<script>alert(1)</script>");
  const result = await processAttachments([
    { kind: "file", filename: "notes.md", mime: "text/markdown", data: md },
    { kind: "file", filename: "photo.png", mime: "image/png", data: PNG_1X1 },
    { kind: "file", filename: "big.txt", size: DEFAULT_MEDIA.maxFileBytes + 1, data: enc("x") },
    { kind: "file", filename: "no-data.txt" },
    { kind: "file", filename: "dir/中文.txt", data: enc("你好") },
  ], "看文件", { settings: { ...DEFAULT_MEDIA } });
  assert.ok(result.text.includes("看文件"));
  assert.ok(result.text.includes("【外部文件：notes.md】\n# 标题\n这是正文\n<script>alert(1)</script>\n【外部文件结束】"));
  assert.ok(result.text.includes("[文件：photo.png]"));
  assert.ok(result.text.includes("[文件：big.txt]"));
  assert.ok(result.text.includes("[文件：no-data.txt]"));
  assert.ok(result.text.includes("【外部文件：中文.txt】\n你好\n【外部文件结束】"));
  assert.equal(result.stats.files, 5);
  assert.equal(result.stats.textFiles, 2);
  // 关闭读取文本文件
  const disabled = await processAttachments([{ kind: "file", filename: "notes.md", data: md }], "", { settings: { ...DEFAULT_MEDIA, readTextFiles: false } });
  assert.equal(disabled.text, "[文件：notes.md]");
  assert.equal(disabled.stats.textFiles, 0);
  // 超过字符上限截断
  const clipped = await processAttachments([{ kind: "file", filename: "long.txt", data: enc("a".repeat(500)) }], "", { settings: { ...DEFAULT_MEDIA, textFileMaxChars: 100 } });
  assert.ok(clipped.text.length < 220);
  assert.ok(clipped.text.includes("[文件内容过长，已截断]"));
  // 二进制即使叫 txt 也不能按文本注入
  const binary = await processAttachments([{ kind: "file", filename: "fake.txt", data: new Uint8Array(1024) }], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(binary.text, "[文件：fake.txt]");
});

test("视频与文本附件：视频由父插件统一占位，文本附件拼进正文；未知附件丢弃", async () => {
  const result = await processAttachments([
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", size: 999999 },
    { kind: "text", text: "附加文本" },
    { kind: "unknown", data: new Uint8Array(1) },
    null,
  ], "主文本", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(result.text, "主文本\n[视频]\n附加文本");
  assert.equal(result.stats.videos, 1);
  assert.equal(result.stats.dropped, 2);
  const onlyVideo = await processAttachments([{ kind: "video" }], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(onlyVideo.text, "[视频]");
});
