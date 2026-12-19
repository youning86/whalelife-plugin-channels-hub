/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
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

test("音频服务优先使用 omni（听说读写）：ASR 与 TTS 都走 omni，不再调用 zonos/voice", async () => {
  const calls: Array<{ via: string; kind: string; input: any }> = [];
  const omni = {
    featureEnabled: async () => true,
    transcribe: async (input: any) => { calls.push({ via: "omni", kind: "asr", input }); return { text: "omni 转写文字", durationMs: 10 }; },
    synthesize: async (input: any) => { calls.push({ via: "omni", kind: "tts", input }); return { mime: "audio/ogg", base64: "T01OSQ==", bytes: 5 }; },
  };
  const zonos = {
    transcribe: async () => { calls.push({ via: "zonos", kind: "asr", input: null }); return { text: "zonos 不应被调用" }; },
    synthesize: async () => { calls.push({ via: "zonos", kind: "tts", input: null }); return { mime: "audio/wav", base64: "Wk9OT1M=" }; },
  };
  const voice = {
    synthesize: async () => { calls.push({ via: "voice", kind: "tts", input: null }); return { mime: "audio/wav", base64: "Vk9JQ0U=" }; },
  };
  const { service, transcribe } = await setup({ omni, zonos, voice });
  const plan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "你好" });
  assert.equal(plan.text, "", "voice_only 只发语音");
  assert.deepEqual(plan.voice, { mime: "audio/ogg", base64: "T01OSQ==" });
  assert.equal(plan.ttsApplied, true);
  assert.equal(calls.at(-1)?.via, "omni");
  assert.equal(calls.at(-1)?.input.text, "你好");
  const bytes = new TextEncoder().encode("OggS-fake-audio");
  const done = await transcribe(bytes);
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") assert.match(done.message.text, /\[语音\] omni 转写文字/);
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

test("omni 关闭/失败时自动回退：omni→zonos→voice；ASR 保留占位并记录警告；全部不可用返回未安装 TTS", async () => {
  const calls: string[] = [];
  let omniListen = true;
  let omniSpeak = true;
  const omni = {
    featureEnabled: async (feature: string) => feature === "listen" ? omniListen : omniSpeak,
    transcribe: async () => { calls.push("omni:asr"); throw new Error("omni ASR 挂了"); },
    synthesize: async () => { calls.push("omni:tts"); throw new Error("omni TTS 超时"); },
  };
  const zonos = {
    transcribe: async () => { calls.push("zonos:asr"); return { text: "zonos 转写文字" }; },
    synthesize: async () => { calls.push("zonos:tts"); return { mime: "audio/wav", base64: "Wk9OT1M=" }; },
  };
  const voice = {
    synthesize: async () => { calls.push("voice:tts"); return { mime: "audio/wav", base64: "Vk9JQ0U=" }; },
  };
  const { env, service, host, transcribe } = await setup({ omni, zonos, voice });
  // omni 失败 → zonos 接手成功
  const plan = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "你好" });
  assert.equal(plan.voice?.base64, "Wk9OT1M=", "omni 失败后回退 zonos");
  assert.deepEqual(calls.slice(-2), ["omni:tts", "zonos:tts"]);
  const done = await transcribe(new TextEncoder().encode("OggS"));
  assert.equal(done.action, "dispatch");
  if (done.action === "dispatch") assert.match(done.message.text, /\[语音\] zonos 转写文字/);
  assert.deepEqual(calls.slice(-2), ["omni:asr", "zonos:asr"]);
  const status = await service.status();
  assert.equal(status.stats.media.transcribed, 1);
  assert.equal(status.stats.media.asrFailed, 0, "回退成功不计 ASR 失败");
  assert.equal(status.stats.tts.synthesized, 1);

  // omni 功能关闭（或服务重载置空）：跳过 omni；zonos 合成失败 → voice 兜底成功
  omniSpeak = false;
  omniListen = false;
  calls.length = 0;
  (zonos as any).synthesize = async () => { calls.push("zonos:tts"); throw new Error("zonos TTS 失败"); };
  (zonos as any).transcribe = async () => { calls.push("zonos:asr"); throw new Error("zonos ASR 超时"); };
  const fallbackVoice = await service.prepareOutbound({ channel: "qq", account: "acc", peer: "direct:1", text: "再来" });
  assert.equal(fallbackVoice.voice?.base64, "Vk9JQ0U=");
  assert.deepEqual(calls, ["zonos:tts", "voice:tts"], "omni 关闭时不调用；zonos 失败后 voice 兜底");
  calls.length = 0;
  const asrFailed = await transcribe(new TextEncoder().encode("OggS2"));
  assert.equal(asrFailed.action, "dispatch");
  if (asrFailed.action === "dispatch") {
    assert.match(asrFailed.message.text, /【未处理音频已缓存：voice\.ogg】/);
    assert.match(asrFailed.message.text, /路径：/);
    assert.match(asrFailed.message.text, /语音转写未成功/);
  }
  assert.deepEqual(calls, ["zonos:asr"], "omni 关闭不调用；zonos ASR 失败后缓存音频路径");
  const failedStatus = await service.status();
  assert.equal(failedStatus.stats.media.transcribed, 1);
  assert.equal(failedStatus.stats.media.asrFailed, 1);
  assert.equal(failedStatus.stats.media.cached, 1);
  assert.ok(env.logs.some((entry) => entry.level === "warn" && /ASR 服务调用失败/.test(entry.message) && /zonos ASR 超时/.test(JSON.stringify(entry.detail))));
  // 服务重载置空后，配置仍可继续回退/降级
  host.set("zonos", null);
  host.set("voice", null);
});

test("omni 关闭时跳过调用；全部 TTS 不可用时报未安装，ASR 全部失败保留占位并计数", async () => {
  const calls: string[] = [];
  const omni = {
    featureEnabled: async () => false,
    transcribe: async () => { calls.push("omni:asr"); return { text: "不应调用" }; },
    synthesize: async () => { calls.push("omni:tts"); return { mime: "audio/wav", base64: "T05J" }; },
  };
  const { env, service, transcribe } = await setup({ omni, zonos: null, voice: null });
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
  const { host, service, mediaDir } = await setup({ omni, zonos: null, voice: null });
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
    assert.match(ok.message.text, /【文件：note\.md · 听说读写处理】\n文件抽取正文\n【文件结束】/);
    assert.match(ok.message.text, /【视频：clip\.mp4 · 听说读写处理】\n视频抽帧摘要\n【视频结束】/);
  }
  assert.equal(readCalls.length, 2);
  assert.equal(readCalls[0].filename, "note.md");
  assert.equal(readCalls[0].kind, undefined);
  assert.equal(readCalls[0].base64, Buffer.from("# hi").toString("base64"));
  assert.equal(readCalls[1].filename, "clip.mp4");
  assert.equal(readCalls[1].kind, "video");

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
  assert.match(noOmniText, /【未处理文件已缓存：missing\.txt】/);
  assert.match(noOmniText, /未安装或未启用「听说读写」（omni）插件的「读」/);
  const lastPath = [...noOmniText.matchAll(/路径：([^\n]+)/g)].map((match) => match[1])[0];
  assert.ok(lastPath && lastPath.startsWith(mediaDir));
  assert.deepEqual(new Uint8Array(await readFile(lastPath)), noOmniBytes);

  const status = await service.status();
  assert.equal(status.stats.media.files, 3);
  assert.equal(status.stats.media.videos, 2);
  assert.equal(status.stats.media.cached, 3);
});
