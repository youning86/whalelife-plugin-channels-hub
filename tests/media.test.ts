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

test("合法入站图片：图片仍作为附件交给宿主，同时把原图缓存到 data/media 并在正文给出缓存路径；超过缓存单文件上限时不保存", async () => {
  const cached: any[] = [];
  const cacheMedia = async (input: any) => { cached.push(input); return { path: "/cache/" + input.filename }; };
  const result = await processAttachments([
    { kind: "image", filename: "少女.png", mime: "image/png", data: PNG_1X1 },
    { kind: "image", data: PNG_1X1 },
  ], "看图", { settings: { ...DEFAULT_MEDIA }, cacheMedia });
  assert.equal(result.images.length, 2);
  assert.equal(result.stats.images, 2);
  assert.equal(result.stats.cached, 2);
  assert.equal(cached.length, 2);
  assert.equal(cached[0].filename, "少女.png");
  assert.equal(cached[0].mime, "image/png");
  assert.deepEqual(cached[0].bytes, PNG_1X1);
  assert.equal(cached[1].filename, "image.png");
  assert.match(result.text, /^看图\n【图片已缓存：少女\.png】\n类型：图片（image\/png，\d+ 字节）\n路径：\/cache\/少女\.png\n说明：图片已作为本条消息的图片附件提供给模型，并已缓存原图。原始图片已缓存到上述路径；模型可直接使用该绝对路径保存、转发或复用原图。\n【缓存媒体结束】/);
  assert.match(result.text, /【图片已缓存：image\.png】[\s\S]*路径：\/cache\/image\.png/);

  // 图片仍交给宿主多模态；超过 cacheMaxFileBytes 时不写入缓存也不附路径块
  const skipped = await processAttachments([
    { kind: "image", filename: "big.png", mime: "image/png", data: PNG_1X1 },
  ], "", { settings: { ...DEFAULT_MEDIA, cacheMaxFileBytes: 8 }, cacheMedia, logger: { info() {}, warn() {} } });
  assert.equal(skipped.images.length, 1);
  assert.equal(skipped.text, "");
  assert.equal(skipped.stats.cached, 0);
  assert.equal(cached.length, 2, "超限图片不调用缓存写入");
});

test("音频附件：omni/ASR 转写为【语音转写】文本；无字节/关闭保留 [语音] 占位；无服务或失败且有缓存时返回缓存路径与说明", async () => {
  const calls: any[] = [];
  const audio = enc("RIFFfake-audio");
  const transcribe = async (input: any) => { calls.push(input); return "今天天气不错"; };
  const result = await processAttachments([
    { kind: "audio", mime: "audio/ogg", filename: "voice.ogg", data: audio },
    { kind: "audio", data: audio },
  ], "帮我听听", { settings: { ...DEFAULT_MEDIA }, transcribe });
  assert.equal(result.text, "帮我听听\n【语音转写】今天天气不错\n【语音转写】今天天气不错");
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

  // 有缓存能力：转写失败/无 ASR 服务时落盘并返回路径与说明
  const cached: any[] = [];
  const cacheMedia = async (input: any) => { cached.push(input); return { path: "/cache/" + input.filename }; };
  const failedCached = await processAttachments([
    { kind: "audio", mime: "audio/ogg", filename: "voice.ogg", data: audio },
  ], "", { settings: { ...DEFAULT_MEDIA }, transcribe: async () => { throw new Error("ASR 不可用"); }, cacheMedia, logger: { info() {}, warn() {} } });
  assert.match(failedCached.text, /^【未处理音频已缓存：voice\.ogg】\n类型：音频（audio\/ogg，\d+ 字节）\n路径：\/cache\/voice\.ogg\n说明：语音转写失败：ASR 不可用。/);
  assert.match(failedCached.text, /【缓存媒体结束】$/);
  assert.equal(failedCached.stats.cached, 1);
  assert.equal(failedCached.stats.asrFailed, 1);
  assert.equal(cached[0].filename, "voice.ogg");
  assert.deepEqual(cached[0].bytes, audio);
  const noServiceCached = await processAttachments([{ kind: "audio", data: audio }], "", { settings: { ...DEFAULT_MEDIA }, cacheMedia });
  assert.match(noServiceCached.text, /【未处理音频已缓存：voice\.bin】/);
  assert.match(noServiceCached.text, /未安装或未启用「听说读写」（omni）/);
  assert.equal(noServiceCached.stats.asrSkipped, 1);
  assert.equal(noServiceCached.stats.cached, 1);
  const cacheBroken = await processAttachments([{ kind: "audio", data: audio }], "", {
    settings: { ...DEFAULT_MEDIA }, cacheMedia: async () => { throw new Error("磁盘满"); }, logger: { info() {}, warn() {} },
  });
  assert.equal(cacheBroken.text, "[语音]", "缓存写入失败回退占位词");
});

test("文件附件：文本类文件只缓存原始文件并返回路径（不展开正文）；非文本交给 omni.read，失败/缺失时缓存路径", async () => {
  const md = enc("# 标题\n这是正文");
  const readCalls: any[] = [];
  const readMedia = async (input: any) => {
    readCalls.push(input);
    throw new Error("不支持的二进制文件");
  };
  const cached: any[] = [];
  const cacheMedia = async (input: any) => { cached.push(input); return { path: "/cache/" + input.filename }; };
  const result = await processAttachments([
    { kind: "file", filename: "notes.md", mime: "text/markdown", data: md },
    { kind: "file", filename: "archive.zip", mime: "application/zip", data: enc("PK-fake") },
    { kind: "file", filename: "photo.png", mime: "image/png", data: PNG_1X1 },
    { kind: "file", filename: "big.txt", size: DEFAULT_MEDIA.maxFileBytes + 1, data: enc("x") },
    { kind: "file", filename: "no-data.txt" },
    { kind: "file", filename: "dir/中文.txt", data: enc("你好") },
  ], "看文件", { settings: { ...DEFAULT_MEDIA }, readMedia, cacheMedia });
  assert.ok(result.text.includes("看文件"));
  // notes.md / 中文.txt：不调用 omni.read，不展开正文，只给缓存路径
  assert.match(result.text, /【文本文件已缓存：notes\.md】\n类型：文件（text\/markdown，\d+ 字节）\n路径：\/cache\/notes\.md\n说明：文本类文件不直接展开正文，仅缓存原始文件供模型按需读取。/);
  assert.match(result.text, /【文本文件已缓存：中文\.txt】\n类型：文件（[^\n]+）\n路径：\/cache\/中文\.txt/);
  assert.equal(result.text.includes("# 标题"), false, "文本文件正文不进入模型上下文");
  assert.equal(result.text.includes("你好"), false, "文本文件正文不进入模型上下文");
  assert.deepEqual(cached[0].bytes, md);
  assert.equal(cached[0].filename, "notes.md");
  // 非文本文件交给 omni.read；失败后同样缓存路径
  assert.deepEqual(readCalls.map((call) => call.filename), ["archive.zip", "photo.png"]);
  assert.ok(result.text.includes("【未处理文件已缓存：archive.zip】"));
  assert.match(result.text, /路径：\/cache\/archive\.zip/);
  assert.match(result.text, /调用「听说读写」插件处理文件失败：不支持的二进制文件/);
  assert.ok(result.text.includes("【未处理文件已缓存：photo.png】"));
  // 超限/无数据无法处理也不缓存
  assert.ok(result.text.includes("[文件：big.txt]"));
  assert.ok(result.text.includes("[文件：no-data.txt]"));
  assert.equal(result.stats.files, 6);
  assert.equal(result.stats.textFiles, 2);
  assert.equal(result.stats.cached, 4);
  assert.deepEqual(cached.map((item) => item.filename), ["notes.md", "archive.zip", "photo.png", "中文.txt"]);

  // 没有 omni.read：非文本有缓存 → 缓存路径与说明；无缓存 → 原占位词（文本文件不依赖 omni）
  const noOmni = await processAttachments([{ kind: "file", filename: "report.pdf", data: enc("%PDF-1.4 fake") }], "", { settings: { ...DEFAULT_MEDIA }, cacheMedia });
  assert.match(noOmni.text, /【未处理文件已缓存：report\.pdf】/);
  assert.match(noOmni.text, /未安装或未启用「听说读写」（omni）插件的「读」/);
  const noCache = await processAttachments([{ kind: "file", filename: "notes.md", data: md }], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(noCache.text, "[文件：notes.md]");

  // 关闭文本文件缓存：不调用 omni.read，也不缓存，只留占位
  let called = 0;
  const disabled = await processAttachments([{ kind: "file", filename: "notes.md", data: md }], "", {
    settings: { ...DEFAULT_MEDIA, readTextFiles: false },
    readMedia: async () => { called += 1; return { text: "不应调用" }; },
    cacheMedia,
  });
  assert.equal(called, 0);
  assert.equal(disabled.text, "[文件：notes.md]");
  assert.equal(disabled.stats.textFiles, 0);
  assert.equal(disabled.stats.cached, 0);

  // 非文本 omni 返回截断标记
  const clipped = await processAttachments([{ kind: "file", filename: "long.pdf", mime: "application/pdf", data: enc("a".repeat(500)) }], "", {
    settings: { ...DEFAULT_MEDIA }, readMedia: async () => ({ text: "截断后的内容", truncated: true }),
  });
  assert.ok(clipped.text.includes("【文件：long.pdf · 听说读写处理】\n截断后的内容\n…[内容过长，已截断]\n【文件结束】"));
});

test("视频附件：交给 omni.read 处理；omni 缺失/失败时缓存原视频并返回路径；无字节/超限只留占位；无效图片缓存路径", async () => {
  const videoBytes = enc("fake-mp4-video-bytes");
  const readCalls: any[] = [];
  let readMedia: (input: any) => Promise<any> = async (input: any) => { readCalls.push(input); return { kind: "video", text: "视频画面摘要与音轨转写" }; };
  const cached: any[] = [];
  const cacheMedia = async (input: any) => { cached.push(input); return { path: "/cache/" + input.filename }; };
  const processed = await processAttachments([
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: videoBytes },
    { kind: "text", text: "附加文本" },
  ], "主文本", { settings: { ...DEFAULT_MEDIA }, readMedia, cacheMedia });
  assert.equal(processed.text, "主文本\n【视频：clip.mp4 · 听说读写处理】\n视频画面摘要与音轨转写\n【视频结束】\n附加文本");
  assert.equal(processed.stats.videos, 1);
  assert.equal(readCalls[0].kind, "video");
  assert.equal(readCalls[0].filename, "clip.mp4");
  assert.equal(readCalls[0].native, true);
  assert.equal(readCalls[0].base64, Buffer.from(videoBytes).toString("base64"));

  // 原生多模态：omni 返回抽帧图片时，正文给出转写/说明，帧图片随消息附给主模型
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const nativeResult = await processAttachments([
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: videoBytes },
  ], "看视频", {
    settings: { ...DEFAULT_MEDIA },
    readMedia: async () => ({
      kind: "video",
      text: "",
      transcript: "音频里说的话",
      durationSeconds: 7.8,
      frames: 2,
      notes: ["未采样部分不要臆测"],
      images: [
        { type: "image", mimeType: "image/jpeg", data: jpeg, detail: "high" },
        { type: "image", mimeType: "image/jpeg", data: jpeg },
      ],
    }),
  });
  assert.equal(nativeResult.images.length, 2);
  assert.equal(nativeResult.images[0].detail, "high");
  assert.ok(nativeResult.text.includes("看视频\n【视频：clip.mp4 · 听说读写处理】\n时长 7.8 秒，抽帧 2 张（随本条消息以图片附上）\n音频转写：音频里说的话\n说明：未采样部分不要臆测\n未采样或未转写的部分不要臆测。\n【视频结束】"));

  // 抽帧不能挤爆 16 张上限：已有 15 张图片时只附加 1 帧；已有 16 张时回退缓存
  const fifteen = Array.from({ length: 15 }, () => ({ kind: "image", data: PNG_1X1 }));
  const roomLimited = await processAttachments([
    ...fifteen,
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: videoBytes },
  ], "", {
    settings: { ...DEFAULT_MEDIA },
    readMedia: async () => ({
      kind: "video", text: "", transcript: "声音", frames: 2,
      images: [
        { type: "image", mimeType: "image/jpeg", data: jpeg },
        { type: "image", mimeType: "image/jpeg", data: jpeg },
      ],
    }),
  });
  assert.equal(roomLimited.images.length, 16);
  assert.ok(roomLimited.text.includes("抽帧 1 张"));
  const full = await processAttachments([
    ...Array.from({ length: 16 }, () => ({ kind: "image", data: PNG_1X1 })),
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: videoBytes },
  ], "", {
    settings: { ...DEFAULT_MEDIA },
    cacheMedia,
    readMedia: async () => ({
      kind: "video", text: "", frames: 1,
      images: [{ type: "image", mimeType: "image/jpeg", data: jpeg }],
    }),
  });
  assert.match(full.text, /【未处理视频已缓存：clip\.mp4】/);
  assert.match(full.text, /本轮图片数量已达上限/);

  // 只有文字（旧版 omni/远端读模型）：保留文本摘要并附上 omni 的说明
  const textOnly = await processAttachments([{ kind: "video", filename: "clip.mp4", data: videoBytes }], "", {
    settings: { ...DEFAULT_MEDIA },
    readMedia: async () => ({ kind: "video", text: "只有音频转写", notes: ["未配置读模型，仅返回音频转写"], audioError: "ASR 超时" }),
  });
  assert.equal(textOnly.images.length, 0);
  assert.ok(textOnly.text.includes("【视频：clip.mp4 · 听说读写处理】\n只有音频转写\n（音频转写未完成：ASR 超时）\n说明：未配置读模型，仅返回音频转写\n【视频结束】"));

  // omni.read 失败 → 缓存视频路径 + 说明
  const failed = await processAttachments([{ kind: "video", filename: "clip.mp4", mime: "video/mp4", data: videoBytes }], "", {
    settings: { ...DEFAULT_MEDIA }, readMedia: async () => { throw new Error("ffmpeg 不可用"); }, cacheMedia, logger: { info() {}, warn() {} },
  });
  assert.match(failed.text, /【未处理视频已缓存：clip\.mp4】/);
  assert.match(failed.text, /路径：\/cache\/clip\.mp4/);
  assert.match(failed.text, /调用「听说读写」插件处理视频失败：ffmpeg 不可用/);
  assert.equal(failed.stats.cached, 1);

  // 没有 omni.read / 没有视频字节 / 超过 maxVideoBytes
  const noOmni = await processAttachments([{ kind: "video", filename: "clip.mp4", data: videoBytes }], "", { settings: { ...DEFAULT_MEDIA }, cacheMedia });
  assert.match(noOmni.text, /【未处理视频已缓存：clip\.mp4】/);
  assert.match(noOmni.text, /未安装或未启用「听说读写」（omni）插件的「读」/);
  const metaOnly = await processAttachments([
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", size: 999999 },
    { kind: "video" },
  ], "", { settings: { ...DEFAULT_MEDIA }, readMedia, cacheMedia });
  assert.equal(metaOnly.text, "[视频：clip.mp4]\n[视频]");
  const tooBig = await processAttachments([{ kind: "video", filename: "big.mp4", data: new Uint8Array(DEFAULT_MEDIA.maxVideoBytes + 1) }], "", { settings: { ...DEFAULT_MEDIA }, readMedia, cacheMedia });
  assert.equal(tooBig.text, "[视频：big.mp4]");
  assert.equal(readCalls.length, 1, "超限视频不交给 omni.read");
  const onlyVideo = await processAttachments([{ kind: "video" }], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(onlyVideo.text, "[视频]");

  // 无效/不支持的图片：有缓存能力时缓存路径；无缓存保持丢弃
  const invalidImage = await processAttachments([{ kind: "image", filename: "anim.gif", mime: "image/gif", data: enc("GIF89a-fake") }], "", { settings: { ...DEFAULT_MEDIA }, cacheMedia });
  assert.match(invalidImage.text, /【未处理图片已缓存：anim\.gif】/);
  assert.match(invalidImage.text, /路径：\/cache\/anim\.gif/);
  assert.equal(invalidImage.stats.cached, 1);
  assert.equal(invalidImage.stats.dropped, 1);
  assert.equal(invalidImage.images.length, 0);
  const droppedNoCache = await processAttachments([{ kind: "image", filename: "anim.gif", data: enc("GIF89a-fake") }, { kind: "unknown", data: new Uint8Array(1) }, null], "", { settings: { ...DEFAULT_MEDIA } });
  assert.equal(droppedNoCache.text, "");
  assert.equal(droppedNoCache.stats.dropped, 3);
});

test("txt/md 文本文件只缓存原始文件并返回路径，不调用 omni.read 展开正文；超过缓存单文件上限的媒体直接不保存", async () => {
  const longText = "甲".repeat(20);
  let readCalls = 0;
  const cached: any[] = [];
  const cacheMedia = async (input: any) => { cached.push(input); return { path: "/cache/" + input.filename }; };
  const result = await processAttachments([
    { kind: "file", filename: "note.txt", mime: "text/plain", data: enc(longText) },
    { kind: "file", filename: "readme.md", mime: "text/markdown", data: enc(longText) },
  ], "", {
    settings: { ...DEFAULT_MEDIA },
    readMedia: async () => { readCalls += 1; return { kind: "text", text: longText }; },
    cacheMedia,
  });
  assert.equal(readCalls, 0, "文本文件不交给 omni.read");
  assert.match(result.text, /【文本文件已缓存：note\.txt】[\s\S]*路径：\/cache\/note\.txt/);
  assert.match(result.text, /【文本文件已缓存：readme\.md】[\s\S]*路径：\/cache\/readme\.md/);
  assert.equal(result.text.includes("甲"), false, "文本正文不进入模型上下文");
  assert.equal(result.text.includes(longText), false);
  assert.equal(result.stats.textFiles, 2);
  assert.equal(result.stats.cached, 2);
  assert.deepEqual(cached.map((item) => item.filename), ["note.txt", "readme.md"]);
  assert.equal(new TextDecoder().decode(cached[0].bytes), longText);

  // 缓存单文件上限：超限的文本/音频/无效图片都不落盘、不计数；刚好等于上限允许缓存
  cached.length = 0;
  const limitSettings = { ...DEFAULT_MEDIA, cacheMaxFileBytes: 4 };
  const skippedText = await processAttachments([
    { kind: "file", filename: "big.txt", mime: "text/plain", data: enc("12345") },
  ], "", { settings: limitSettings, cacheMedia, logger: { info() {}, warn() {} } });
  assert.equal(skippedText.text, "[文件：big.txt]");
  assert.equal(skippedText.stats.cached, 0);
  const skippedAudio = await processAttachments([
    { kind: "audio", filename: "voice.ogg", mime: "audio/ogg", data: enc("12345") },
  ], "", { settings: limitSettings, cacheMedia, logger: { info() {}, warn() {} } });
  assert.equal(skippedAudio.text, "[语音]");
  assert.equal(skippedAudio.stats.cached, 0);
  const skippedImage = await processAttachments([
    { kind: "image", filename: "bad.gif", mime: "image/gif", data: enc("12345") },
  ], "", { settings: limitSettings, cacheMedia, logger: { info() {}, warn() {} } });
  assert.equal(skippedImage.text, "");
  assert.equal(cached.length, 0, "超过上限的媒体不调用缓存写入");
  const fitAudio = await processAttachments([
    { kind: "audio", filename: "voice.ogg", mime: "audio/ogg", data: enc("1234") },
  ], "", { settings: limitSettings, cacheMedia });
  assert.match(fitAudio.text, /【未处理音频已缓存：voice\.ogg】/);
  assert.equal(fitAudio.stats.cached, 1);
  assert.equal(cached.length, 1);
});
