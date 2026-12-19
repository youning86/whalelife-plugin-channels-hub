/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../index.ts";
import type { HubApi } from "../shared/contract.ts";
import { fakeContext } from "./helpers.ts";

type Listener = (binding: any) => unknown;

function optionalHost(initial: Record<string, any>) {
  const services: Record<string, any> = { ...initial };
  const listeners = new Map<string, Listener[]>();
  const signal = new AbortController().signal;
  const bindingOf = (name: string) => services[name]
    ? { service: services[name], signal, effect: (fn: () => any) => fn() }
    : undefined;
  return {
    optional(name: string, listener: Listener) {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      listener(bindingOf(name));
      return () => {};
    },
    set(name: string, value: any) {
      services[name] = value;
      for (const listener of listeners.get(name) ?? []) listener(bindingOf(name));
    },
  };
}

async function setup(initial: Record<string, any>) {
  const host = optionalHost(initial);
  const env = fakeContext({ optional: host.optional });
  env.savedConfig["config.json"] = {
    channels: {
      qq: { ttsMode: "voice_only" },
      feishu: { ttsMode: "voice_and_text" },
    },
  };
  const mediaDir = await mkdtemp(join(tmpdir(), "channels-hub-audio-"));
  await apply(env.ctx, { mediaDir });
  const service = env.provided.get("channels-hub") as HubApi;
  assert.ok(service, "父插件应提供 channels-hub 服务");
  const transcribe = async (bytes: Uint8Array) => {
    const collected = await service.ingest({
      channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
      messageId: "m-" + Math.random().toString(36).slice(2), text: "", hasMedia: true,
    });
    assert.equal(collected.action, "collect");
    if (collected.action !== "collect") throw new Error("unreachable");
    return await service.submit({
      ticket: collected.ticket,
      attachments: [{ kind: "audio", mime: "audio/ogg", filename: "voice.ogg", data: bytes }],
    });
  };
  return { env, host, service, transcribe, mediaDir };
}

test("音频服务使用 omni（听说读写）：ASR 与 TTS 都走 omni，不回退旧语音插件", async () => {
  const calls: Array<{ via: string; kind: string; input: any }> = [];
  const omni = {
    featureEnabled: async () => true,
    transcribe: async (input: any) => { calls.push({ via: "omni", kind: "asr", input }); return { text: "omni 转写文字", durationMs: 10 }; },
    synthesize: async (input: any) => { calls.push({ via: "omni", kind: "tts", input }); return { mime: "audio/ogg", base64: "T01OSQ==", bytes: 5 }; },
  };
  const { service, transcribe } = await setup({ omni });
  const plan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "你好" });
  assert.equal(plan.text, "", "voice_only 只发语音");
  assert.deepEqual(plan.voice, { mime: "audio/ogg", base64: "T01OSQ==" });
  assert.equal(plan.ttsApplied, true);
  assert.equal(calls.at(-1)?.via, "omni");
  assert.equal(calls.at(-1)?.input.text, "你好");
  const bytes = new TextEncoder().encode("OggS-fake-audio");
  const done = await transcribe(bytes);
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") assert.match(done.message.text, /【语音转写】omni 转写文字/);
  const asrCall = calls.find((call) => call.kind === "asr")!;
  assert.equal(asrCall.via, "omni");
  assert.equal(asrCall.input.base64, Buffer.from(bytes).toString("base64"));
  assert.equal(asrCall.input.mime, "audio/ogg");
  assert.equal(asrCall.input.filename, "voice.ogg");
  assert.equal(calls.some((call) => call.via !== "omni"), false, "omni 可用时不调用回退服务");
  const status = await service.status();
  assert.equal(status.stats.media.transcribed, 1);
  assert.equal(status.stats.media.asrFailed, 0);
  assert.equal(status.stats.tts.synthesized, 1);
});

test("omni 失败/关闭时：TTS 回退文本并记录错误，ASR 直接缓存音频路径；omni 被移除时同样缓存", async () => {
  const calls: string[] = [];
  let omniListen = true;
  let omniSpeak = true;
  const omni = {
    featureEnabled: async (feature: string) => feature === "listen" ? omniListen : omniSpeak,
    transcribe: async () => { calls.push("omni:asr"); throw new Error("omni ASR 挂了"); },
    synthesize: async () => { calls.push("omni:tts"); throw new Error("omni TTS 超时"); },
  };
  const { env, service, host, transcribe } = await setup({ omni });
  // omni TTS 失败 → 回退文本并带 ttsError；omni ASR 失败 → 直接缓存音频路径（不再尝试任何旧插件）
  const plan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "你好" });
  assert.equal(plan.text, "你好", "TTS 失败回退文本");
  assert.equal(plan.voice, undefined);
  assert.match(plan.ttsError ?? "", /omni TTS 超时/);
  assert.deepEqual(calls, ["omni:tts"]);
  const done = await transcribe(new TextEncoder().encode("OggS"));
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") {
    assert.match(done.message.text, /【未处理音频已缓存：voice\.ogg】/);
    assert.match(done.message.text, /路径：/);
    assert.match(done.message.text, /语音转写未成功/);
  }
  assert.deepEqual(calls, ["omni:tts", "omni:asr"]);
  assert.ok(env.logs.some((entry) => entry.level === "warn" && /omni ASR 调用失败/.test(entry.message)));
  let status = await service.status();
  assert.equal(status.stats.media.transcribed, 0);
  assert.equal(status.stats.media.asrFailed, 1);
  assert.equal(status.stats.media.cached, 1);
  assert.equal(status.stats.tts.failed, 1);
  assert.equal(status.stats.tts.noService, 0);

  // omni 功能关闭：跳过 omni 调用；TTS 无可用服务报未安装并回退文本；ASR 直接缓存
  omniSpeak = false;
  omniListen = false;
  calls.length = 0;
  const disabledPlan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "再来" });
  assert.equal(disabledPlan.text, "再来");
  assert.equal(disabledPlan.voice, undefined);
  assert.match(disabledPlan.ttsError ?? "", /未安装可用的 TTS 服务/);
  assert.deepEqual(calls, [], "omni 关闭时不调用");
  const asrFailed = await transcribe(new TextEncoder().encode("OggS2"));
  assert.equal(asrFailed.action, "dispatch");
  if (asrFailed.action === "dispatch") {
    assert.match(asrFailed.message.text, /【未处理音频已缓存：voice\.ogg】/);
    assert.match(asrFailed.message.text, /语音转写未成功/);
  }
  assert.deepEqual(calls, [], "omni 关闭时不调用其 transcribe，也不存在旧插件回退");
  status = await service.status();
  assert.equal(status.stats.media.asrFailed, 2);
  assert.equal(status.stats.media.cached, 2);
  assert.equal(status.stats.tts.noService, 1);
  assert.equal(status.stats.tts.failed, 1);

  // omni 服务被移除：TTS 仍回退文本报未安装；ASR 无提供者 → 跳过并缓存
  host.set("omni", null);
  calls.length = 0;
  const removedPlan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "还在" });
  assert.equal(removedPlan.text, "还在");
  assert.equal(removedPlan.voice, undefined);
  assert.match(removedPlan.ttsError ?? "", /未安装可用的 TTS 服务/);
  const missing = await transcribe(new TextEncoder().encode("OggS3"));
  if (missing.action === "dispatch") {
    assert.match(missing.message.text, /【未处理音频已缓存：voice\.ogg】/);
    assert.match(missing.message.text, /未安装或未启用「听说读写」（omni）插件的「听」或其它 ASR 服务/);
  }
  assert.deepEqual(calls, [], "omni 被移除后不再有任何语音提供者");
  status = await service.status();
  assert.equal(status.stats.media.asrSkipped, 1);
  assert.equal(status.stats.media.cached, 3);
  assert.equal(status.stats.tts.noService, 2);
});

test("omni 关闭时跳过调用；全部 TTS 不可用时报未安装，ASR 缓存音频并计数", async () => {
  const calls: string[] = [];
  const omni = {
    featureEnabled: async () => false,
    transcribe: async () => { calls.push("omni:asr"); return { text: "不应调用" }; },
    synthesize: async () => { calls.push("omni:tts"); return { mime: "audio/wav", base64: "T05J" }; },
  };
  const { env, service, transcribe } = await setup({ omni });
  const plan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "你好" });
  assert.equal(plan.text, "你好");
  assert.equal(plan.voice, undefined);
  assert.match(plan.ttsError ?? "", /未安装可用的 TTS/);
  assert.deepEqual(calls, [], "omni 功能关闭时不应调用其 synthesize/transcribe");
  const done = await transcribe(new TextEncoder().encode("OggS"));
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") {
    assert.match(done.message.text, /【未处理音频已缓存：voice\.ogg】/);
    assert.match(done.message.text, /类型：音频（audio\/ogg，4 字节）/);
    assert.match(done.message.text, /语音转写未成功（未安装或未启用「听说读写」omni/);
  }
  assert.deepEqual(calls, [], "无可用 ASR 时 omni 也不应被调用");
  const status = await service.status();
  assert.equal(status.stats.tts.noService, 1);
  assert.equal(status.stats.media.asrFailed, 1);
  assert.equal(status.stats.media.cached, 1);
  assert.equal(env.logs.some((entry) => entry.level === "warn" && /ASR 服务调用失败/.test(entry.message)), false, "没有尝试任何 ASR 时不记录调用失败");
});

test("文件与视频优先交给 omni.read（听说读写）；omni 调用失败或缺失时缓存原文件并把路径与说明交给模型", async () => {
  const readCalls: any[] = [];
  const omni = {
    featureEnabled: async () => true,
    read: async (input: any) => {
      readCalls.push(input);
      if (input.filename === "bad.pdf" || input.filename === "bad.mp4") throw new Error("omni read 失败");
      return { kind: input.kind === "video" ? "video" : "text", text: input.kind === "video" ? "视频抽帧摘要" : "文件抽取正文" };
    },
  };
  const { host, service, mediaDir } = await setup({ omni });
  const submit = async (messageId: string, attachments: any[]) => {
    const collected = await service.ingest({
      channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
      messageId, text: "", hasMedia: true,
    });
    assert.equal(collected.action, "collect");
    if (collected.action !== "collect") throw new Error("unreachable");
    return await service.submit({ ticket: collected.ticket, attachments });
  };
  const ok = await submit("f1", [
    { kind: "file", filename: "note.md", mime: "text/markdown", data: new TextEncoder().encode("# hi") },
    { kind: "video", filename: "clip.mp4", mime: "video/mp4", data: new TextEncoder().encode("mp4-bytes") },
  ]);
  assert.equal(ok.action, "dispatch");
  if (ok.action === "dispatch") {
    assert.match(ok.message.text, /【文本文件已缓存：note\.md】\n类型：文件（text\/markdown，4 字节）\n路径：([^\n]+)\n说明：文本类文件不直接展开正文，仅缓存原始文件供模型按需读取。/);
    assert.equal(ok.message.text.includes("文件抽取正文"), false, "文本文件正文不进入模型上下文");
    assert.match(ok.message.text, /【视频：clip\.mp4 · 听说读写处理】\n视频抽帧摘要\n【视频结束】/);
    const notePath = /【文本文件已缓存：note\.md】[\s\S]*?路径：([^\n]+)/.exec(ok.message.text)?.[1];
    assert.ok(notePath && notePath.startsWith(mediaDir), "文本文件缓存路径应位于 mediaDir 下");
    assert.equal(await readFile(notePath!, "utf8"), "# hi", "缓存的是原始文本文件");
  }
  assert.equal(readCalls.length, 1, "文本文件不交给 omni.read，仅视频交给 omni.read");
  assert.equal(readCalls[0].filename, "clip.mp4");
  assert.equal(readCalls[0].kind, "video");

  // omni.read 抛错 → 缓存原文件到 mediaDir，正文给出路径与说明
  const pdfBytes = new TextEncoder().encode("%PDF-fake-content");
  const videoBytes = new TextEncoder().encode("mp4-fake-content");
  const failed = await submit("f2", [
    { kind: "file", filename: "bad.pdf", mime: "application/pdf", data: pdfBytes },
    { kind: "video", filename: "bad.mp4", mime: "video/mp4", data: videoBytes },
  ]);
  assert.equal(failed.action, "dispatch");
  let failedText = "";
  if (failed.action === "dispatch") failedText = failed.message.text;
  assert.match(failedText, /【未处理文件已缓存：bad\.pdf】/);
  assert.match(failedText, /【未处理视频已缓存：bad\.mp4】/);
  assert.match(failedText, /调用「听说读写」插件处理文件失败：omni read 失败/);
  assert.match(failedText, /调用「听说读写」插件处理视频失败：omni read 失败/);
  const paths = [...failedText.matchAll(/路径：([^\n]+)/g)].map((match) => match[1]);
  assert.equal(paths.length, 2);
  assert.ok(paths.every((path) => path.startsWith(mediaDir)), "缓存路径应位于 mediaDir 下");
  assert.deepEqual(new Uint8Array(await readFile(paths[0])), pdfBytes);
  assert.deepEqual(new Uint8Array(await readFile(paths[1])), videoBytes);
  assert.match(failedText, /【缓存媒体结束】/);

  // omni 服务被移除（没有听说读写插件）→ 仍缓存原文件，不报错
  host.set("omni", null);
  const noOmniBytes = new TextEncoder().encode("plain file");
  const noOmni = await submit("f3", [{ kind: "file", filename: "missing.txt", data: noOmniBytes }]);
  assert.equal(noOmni.action, "dispatch");
  let noOmniText = "";
  if (noOmni.action === "dispatch") noOmniText = noOmni.message.text;
  assert.match(noOmniText, /【文本文件已缓存：missing\.txt】/);
  assert.match(noOmniText, /文本类文件不直接展开正文，仅缓存原始文件供模型按需读取/);
  const lastPath = [...noOmniText.matchAll(/路径：([^\n]+)/g)].map((match) => match[1])[0];
  assert.ok(lastPath && lastPath.startsWith(mediaDir));
  assert.deepEqual(new Uint8Array(await readFile(lastPath)), noOmniBytes);

  const status = await service.status();
  assert.equal(status.stats.media.files, 3);
  assert.equal(status.stats.media.videos, 2);
  assert.equal(status.stats.media.cached, 4, "note.md、bad.pdf、bad.mp4、missing.txt");
  assert.equal(status.stats.media.textFiles, 2, "note.md 与 missing.txt 以缓存路径方式处理");
});

test("视频原生多模态：omni.read 请求 native，抽帧转成消息图片随正文派发，无效帧被过滤；仅文本时保持文本摘要", async () => {
  const calls: Array<{ input: any; options: any }> = [];
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const omni = {
    featureEnabled: async () => true,
    read: async (input: any, options: any) => {
      calls.push({ input, options });
      if (input.filename === "with-frames.mp4") {
        return {
          kind: "video", text: "", durationSeconds: 3.2, frames: 1, notes: ["未采样部分不要臆测"],
          native: {
            images: [
              { mime: "image/jpeg", base64: Buffer.from(jpeg).toString("base64"), detail: "high" },
              { mime: "image/gif", base64: Buffer.from("GIF89a-fake").toString("base64") },
            ],
            transcript: "视频里说的话",
          },
        };
      }
      return { kind: "video", text: "远端读模型摘要" };
    },
  };
  const { service } = await setup({ omni });
  const submit = async (messageId: string, attachments: any[]) => {
    const collected = await service.ingest({
      channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
      messageId, text: "", hasMedia: true,
    });
    assert.equal(collected.action, "collect");
    if (collected.action !== "collect") throw new Error("unreachable");
    return await service.submit({ ticket: collected.ticket, attachments });
  };
  const video = { kind: "video", filename: "with-frames.mp4", mime: "video/mp4", data: new TextEncoder().encode("mp4-bytes") };
  const done = await submit("v1", [video]);
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") {
    assert.equal(done.images?.length, 1, "只保留合法的 JPEG 抽帧");
    assert.equal(done.images?.[0].mimeType, "image/jpeg");
    assert.equal(done.images?.[0].detail, "high");
    assert.deepEqual([...done.images![0].data], [...jpeg]);
    assert.match(done.message.text, /【视频：with-frames\.mp4 · 听说读写处理】\n时长 3\.2 秒，抽帧 1 张/);
    assert.match(done.message.text, /音频转写：视频里说的话/);
    assert.match(done.message.text, /说明：未采样部分不要臆测/);
  }
  const first = calls.find((call) => call.input.filename === "with-frames.mp4")!;
  assert.equal(first.input.kind, "video");
  assert.equal(first.input.native, true);
  assert.equal(first.options.native, true);
  assert.ok(first.options.signal instanceof AbortSignal);

  // 远端读模型/旧版 omni 只返回文本：不附加图片，文本摘要照常进入正文
  const textOnly = await submit("v2", [{ kind: "video", filename: "remote.mp4", mime: "video/mp4", data: new TextEncoder().encode("mp4-bytes") }]);
  assert.equal(textOnly.action, "dispatch");
  if (textOnly.action === "dispatch") {
    assert.equal(textOnly.images, undefined);
    assert.match(textOnly.message.text, /【视频：remote\.mp4 · 听说读写处理】\n远端读模型摘要\n【视频结束】/);
  }
});

test("缓存策略来自配置并立即生效：保留天数与单文件上限写入状态，超过上限不保存", async () => {
  const env = fakeContext();
  env.savedConfig["config.json"] = { media: { cacheRetentionDays: 3, cacheMaxFileBytes: 65536 } };
  const mediaDir = await mkdtemp(join(tmpdir(), "channels-hub-cache-policy-"));
  await apply(env.ctx, { mediaDir });
  const service = env.provided.get("channels-hub") as HubApi;
  const submit = async (messageId: string, data: Uint8Array) => {
    const collected = await service.ingest({
      channel: "qq", account: "acc", kind: "direct", conversationId: "100", senderId: "200",
      messageId, text: "", hasMedia: true,
    });
    assert.equal(collected.action, "collect");
    if (collected.action !== "collect") throw new Error("unreachable");
    return await service.submit({ ticket: collected.ticket, attachments: [{ kind: "audio", filename: "voice.ogg", mime: "audio/ogg", data }] });
  };
  const tooBig = await submit("c1", new Uint8Array(65537));
  assert.equal(tooBig.action, "dispatch");
  if (tooBig.action === "dispatch") assert.equal(tooBig.message.text, "[语音]");
  assert.deepEqual(await readdir(mediaDir).catch(() => []), [], "超过单文件上限的媒体不落盘");
  const fit = await submit("c2", new Uint8Array(65536));
  assert.equal(fit.action, "dispatch");
  if (fit.action === "dispatch") assert.match(fit.message.text, /【未处理音频已缓存：voice\.ogg】/);
  assert.equal((await readdir(mediaDir)).length, 1);
  const status = await service.status();
  assert.equal(status.media.cacheRetentionDays, 3);
  assert.equal(status.media.cacheMaxFileBytes, 65536);
  assert.equal(status.stats.media.cached, 1);
});
