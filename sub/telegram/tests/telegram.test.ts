/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { TelegramClient, displayName, extractTelegramText, imageFileIds, safeError, testTelegram } from "../src/bot.ts";
import { DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerTelegramPage } from "../src/page.ts";
import { bytesResponse, callHandler, fakeContext, fakeHub, flush, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "TG-SECRET-TOKEN";
const BASE = "https://tg.test";

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

test("Telegram 账号配置：旧单账号迁移、accounts 列表与密钥合并", () => {
  const legacy = parseConfig({ botToken: " " + SECRET + " ", apiBase: BASE + "/", account: " acc ", pollTimeoutSec: 999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "acc");
  assert.equal(legacy.accounts[0].botToken, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].pollTimeoutSec, 60);
  assert.equal(parseConfig({ enabled: false }).accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);
  const parsed = parseConfig({ accounts: [
    { id: "tg-a", botToken: "tok-a", apiBase: BASE },
    { id: "tg-a", botToken: "dup" },
    { id: "bad id", botToken: "x" },
  ] });
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.accounts[0].id, "tg-a");
  const merged = mergeAccounts(parsed.accounts, [
    { id: "tg-a", pollTimeoutSec: 10, botToken: "" },
    { id: "tg-b", botToken: "tok-b", apiBase: BASE },
  ]);
  assert.equal(merged[0].botToken, "tok-a", "留空保持原令牌");
  assert.equal(merged[0].pollTimeoutSec, 10);
  assert.equal(merged[1].id, "tg-b");
  assert.equal(merged[1].botToken, "tok-b");
  assert.equal(redactAccounts(merged)[0].botToken, "saved");
  assert.throws(() => mergeAccounts([], [{ id: "tg-a" }, { id: "tg-a" }]), /账号 ID 重复/);
  const fallback = sanitize({ apiBase: "ftp://bad" });
  assert.equal(fallback.apiBase, DEFAULTS.apiBase);
  assert.equal(configured(sanitize({})).ok, false);
  assert.match(configured(sanitize({})).reason ?? "", /缺少 botToken/);
  assert.equal(configured(merged[0]).ok, true);
});

test("Telegram 文本解析：mention / text_mention / 手打 @ / 其它用户 mention", () => {
  let parsed = extractTelegramText({
    text: "@MyBot 你好", entities: [{ type: "mention", offset: 0, length: 6 }],
  }, "999", "MyBot");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "你好");
  parsed = extractTelegramText({
    text: "请 看 @BotUser 谢谢", entities: [{ type: "text_mention", offset: 4, length: 8, user: { id: 999 } }],
  }, "999", "BotUser");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "请 看 谢谢");
  parsed = extractTelegramText({ text: "hey @mybot help" }, "999", "MyBot");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "hey help");
  parsed = extractTelegramText({
    text: "@Other 你好", entities: [{ type: "mention", offset: 0, length: 6 }],
  }, "999", "MyBot");
  assert.equal(parsed.mentioned, false);
  assert.equal(parsed.text, "@Other 你好", "不是自己的 mention 原样保留");
  parsed = extractTelegramText({ caption: "带图说明", caption_entities: [] }, "999", "MyBot");
  assert.equal(parsed.text, "带图说明");
  assert.equal(parsed.mentioned, false);
  assert.equal(displayName({ first_name: "Alice", last_name: "Wang", username: "alice" }), "Alice Wang");
  assert.equal(displayName({ username: "alice" }), "@alice");
  assert.deepEqual(imageFileIds({ photo: [{ file_id: "small", width: 10 }, { file_id: "big", width: 100 }] }), ["big"]);
  assert.deepEqual(imageFileIds({ document: { file_id: "doc", mime_type: "image/png" } }), ["doc"]);
  assert.deepEqual(imageFileIds({ document: { file_id: "pdf", mime_type: "application/pdf" } }), []);
  assert.equal(safeError(new Error("url " + SECRET + " failed"), SECRET).includes(SECRET), false);
});

function telegramHarness(overrides: Record<string, any> = {}, options: { batches?: any[][]; failGetMe?: boolean } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), botToken: (overrides.botToken ?? SECRET), apiBase: BASE };
  const calls: Array<{ method: string; path: string; body: any; form?: FormData | null }> = [];
  const batches = options.batches ?? [];
  let pollIndex = 0;
  let waiting = 0;
  const fetchImpl = async (url: string, init: any = {}): Promise<Response> => {
    const parsed = new URL(url);
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const body = !isForm && init.body ? JSON.parse(String(init.body)) : {};
    const path = parsed.pathname;
    const tokenPrefix = "/bot" + settings.botToken + "/";
    if (path.startsWith(tokenPrefix)) {
      const method = path.slice(tokenPrefix.length);
      calls.push({ method, path, body, form: isForm ? init.body : null });
      if (method === "getMe") {
        if (options.failGetMe) return jsonResponse({ ok: false, description: "Unauthorized" }, 401);
        return jsonResponse({ ok: true, result: { id: 999, is_bot: true, username: "mybot", first_name: "My" } });
      }
      if (method === "getUpdates") {
        if (pollIndex < batches.length) {
          const result = batches[pollIndex];
          pollIndex += 1;
          return jsonResponse({ ok: true, result });
        }
        waiting += 1;
        return await new Promise<never>((_, reject) => {
          const signal: AbortSignal = init.signal;
          if (signal.aborted) { reject(new DOMException("Aborted", "AbortError")); return; }
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (method === "getFile") return jsonResponse({ ok: true, result: { file_id: body.file_id, file_path: "photos/a.png", file_size: 128 } });
      if (method === "sendMessage") return jsonResponse({ ok: true, result: { message_id: 1000 + calls.length } });
      if (method === "sendAudio") return jsonResponse({ ok: true, result: { message_id: 2000 + calls.length } });
      if (method === "sendPhoto") return jsonResponse({ ok: true, result: { message_id: 3000 + calls.length } });
      return jsonResponse({ ok: false, description: "unknown method" }, 404);
    }
    if (path.startsWith("/file/bot" + settings.botToken + "/")) return bytesResponse(PNG_1X1);
    return jsonResponse({ ok: false, description: "not found" }, 404);
  };
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (state: string, detail = "", identity = "") => { reports.push({ state, detail, identity }); },
  };
  const client = new TelegramClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal, fetch: fetchImpl, now: () => 1_700_000_000_000,
  });
  return { client, calls, delivered, reports, get waiting() { return waiting; } };
}

test("TelegramClient 长轮询入站：群 @ + 图片懒加载、单聊文本、offset 递增", async () => {
  const groupUpdate = {
    update_id: 1,
    message: {
      message_id: 10, date: 1_700_000_000,
      chat: { id: -1001, type: "supergroup" }, from: { id: 42, is_bot: false, first_name: "Alice" },
      caption: "@mybot 看", caption_entities: [{ type: "mention", offset: 0, length: 6 }],
      photo: [{ file_id: "small", width: 10 }, { file_id: "big", width: 100 }],
    },
  };
  const directUpdate = {
    update_id: 2,
    message: {
      message_id: 11, date: 1_700_000_001,
      chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false, first_name: "Alice" },
      text: "你好",
    },
  };
  const h = telegramHarness({}, { batches: [[groupUpdate], [directUpdate]] });
  await h.client.start();
  await waitFor(() => h.delivered.length === 2);
  const group = h.delivered[0].event;
  assert.equal(group.kind, "group");
  assert.equal(group.conversationId, "-1001");
  assert.equal(group.senderId, "42");
  assert.equal(group.senderName, "Alice");
  assert.equal(group.messageId, "10");
  assert.equal(group.mentioned, true);
  assert.equal(group.atMentioned, true);
  assert.equal(group.text, "看");
  assert.equal(group.hasMedia, true);
  const attachments = await h.delivered[0].options.collectAttachments({ image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 0, maxAttachments: 32 });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.equal(attachments[0].filename, "photo.jpg");
  assert.deepEqual(attachments[0].data, PNG_1X1);
  const direct = h.delivered[1].event;
  assert.equal(direct.kind, "direct");
  assert.equal(direct.conversationId, "42");
  assert.equal(direct.mentioned, false);
  assert.equal(direct.text, "你好");
  assert.equal(direct.hasMedia, false);
  const polls = h.calls.filter((call) => call.method === "getUpdates");
  assert.equal(polls[0].body.offset, undefined);
  assert.equal(polls[1].body.offset, 2, "offset 应更新为 update_id+1");
  assert.equal(polls[0].body.timeout, 25);
  assert.ok(h.reports.some((report) => report.state === "online" && /@mybot/.test(report.identity)));
  h.client.stop();
  await waitFor(() => h.waiting >= 1);
  await flush();
});

test("Telegram 群触发增强：回复 Bot 视作 @、开头称呼 first_name、quote/replyTo 透传", async () => {
  const h = telegramHarness({}, { batches: [] });
  await h.client.start();
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  const base = { chat: { id: -1001, type: "supergroup" }, from: { id: 42, is_bot: false, first_name: "Alice" }, date: 1_700_000_000 };
  await h.client.handleUpdate({
    update_id: 1,
    message: {
      ...base, message_id: 30, text: "继续",
      reply_to_message: { message_id: 10, from: { id: 999, is_bot: true, first_name: "My", username: "mybot" }, text: "上一条" },
    },
  });
  const reply = h.delivered[0].event;
  assert.equal(reply.mentioned, true, "回复 Bot 消息视作 @");
  assert.equal(reply.atMentioned, false, "回复 Bot 消息不算明确 @，不固定引用");
  assert.equal(reply.replyTo, "10");
  assert.equal(reply.quote.messageId, "10");
  assert.equal(reply.quote.senderId, "999");
  assert.equal(reply.quote.text, "上一条");
  assert.equal(reply.text, "继续");
  // 开头称呼 Bot 的 first_name
  await h.client.handleUpdate({ update_id: 2, message: { ...base, message_id: 31, text: "My 你好" } });
  assert.equal(h.delivered[1].event.mentioned, true);
  assert.equal(h.delivered[1].event.atMentioned, false, "开头称呼 first_name 不算明确 @");
  await h.client.handleUpdate({ update_id: 3, message: { ...base, message_id: 32, text: "Myth 你好" } });
  assert.equal(h.delivered[2].event.mentioned, false);
  // 回复普通用户：不带 @，但保留引用
  await h.client.handleUpdate({
    update_id: 4,
    message: { ...base, message_id: 33, text: "普通回复", reply_to_message: { message_id: 11, from: { id: 43, first_name: "Bob" }, text: "别人的话" } },
  });
  const otherReply = h.delivered[3].event;
  assert.equal(otherReply.mentioned, false);
  assert.equal(otherReply.replyTo, "11");
  assert.equal(otherReply.quote.text, "别人的话");
  // 回复 Bot 的纯图片消息：quote 标记 hasMedia
  await h.client.handleUpdate({
    update_id: 5,
    message: {
      ...base, message_id: 34, caption: "看图",
      photo: [{ file_id: "p1", width: 10 }],
      reply_to_message: { message_id: 12, from: { id: 999, is_bot: true }, photo: [{ file_id: "old" }] },
    },
  });
  const mediaReply = h.delivered[4].event;
  assert.equal(mediaReply.mentioned, true);
  assert.equal(mediaReply.quote.hasMedia, true);
  h.client.stop();
});

test("TelegramClient 出站：按 4000 切分、首段引用原消息、群聊带后缀 peer 仍发 chat_id", async () => {
  const h = telegramHarness({}, { batches: [] });
  await h.client.start();
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  const signal = new AbortController().signal;
  const text = "字".repeat(9000);
  await h.client.send({ channel: "hub-telegram", account: "default", peer: "group:-1001:42", sessionId: "s", text, deliveryId: "d", replyTo: "10" } as any, { signal });
  const sends = h.calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 3);
  assert.equal(sends[0].body.chat_id, "-1001");
  assert.equal(sends[0].body.text.length, 4000);
  assert.equal(sends[0].body.reply_to_message_id, 10);
  assert.equal(sends[0].body.allow_sending_without_reply, true);
  assert.equal(sends[1].body.text.length, 4000);
  assert.equal("reply_to_message_id" in sends[1].body, false);
  assert.equal(sends[2].body.text.length, 1000);
  await assert.rejects(() => h.client.send({ channel: "hub-telegram", account: "default", peer: "direct:abc", text: "x" } as any, { signal }), /会话 ID 无效/);
  h.client.stop();
});

test("Telegram 附件归一化：语音/音频/文档/视频交给父插件，视频在 limits.video 内下载字节", async () => {
  const h = telegramHarness({}, { batches: [] });
  const base = { chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false, first_name: "Alice" }, date: 1_700_000_000 };
  await h.client.handleUpdate({ update_id: 1, message: { ...base, message_id: 20, voice: { file_id: "v1", mime_type: "audio/ogg", file_name: "voice.ogg" } } });
  await h.client.handleUpdate({ update_id: 2, message: { ...base, message_id: 21, document: { file_id: "d1", file_name: "note.txt", mime_type: "text/plain", file_size: 12 } } });
  await h.client.handleUpdate({ update_id: 3, message: { ...base, message_id: 22, video: { file_id: "vid1", file_name: "clip.mp4", mime_type: "video/mp4", file_size: 999 } } });
  assert.equal(h.delivered.length, 3);
  for (const item of h.delivered) {
    assert.equal(item.event.text, "", "平台占位/转写由父插件统一生成");
    assert.equal(item.event.hasMedia, true);
  }
  const limits = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };
  const voice = await h.delivered[0].options.collectAttachments(limits);
  assert.equal(voice[0].kind, "audio");
  assert.equal(voice[0].mime, "audio/ogg");
  assert.equal(voice[0].filename, "voice.ogg");
  assert.ok(voice[0].data instanceof Uint8Array && voice[0].data.length > 0);
  const doc = await h.delivered[1].options.collectAttachments(limits);
  assert.equal(doc[0].kind, "file");
  assert.equal(doc[0].filename, "note.txt");
  assert.ok(doc[0].data instanceof Uint8Array);
  const video = await h.delivered[2].options.collectAttachments(limits);
  assert.equal(video[0].kind, "video");
  assert.equal(video[0].filename, "clip.mp4");
  assert.ok(video[0].data instanceof Uint8Array && video[0].data.length > 0, "视频在 limits.video 内下载字节");
  assert.equal(h.calls.some((call) => call.method === "getFile" && call.body?.file_id === "vid1"), true, "视频调用 getFile 下载");
  h.client.stop();
});

test("TelegramClient 出站 TTS：voice_only 用 sendAudio 上传 WAV，voice_and_text 再发文本", async () => {
  const h = telegramHarness({}, { batches: [] });
  const signal = new AbortController().signal;
  const plan = { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true };
  await h.client.send({ channel: "hub-telegram", account: "default", peer: "direct:42", sessionId: "s", text: "原文本", deliveryId: "d", replyTo: "10" } as any, { signal }, plan);
  const audioCall = h.calls.find((call) => call.method === "sendAudio");
  assert.ok(audioCall && audioCall.form);
  assert.equal(audioCall!.form!.get("chat_id"), "42");
  assert.equal(audioCall!.form!.get("reply_to_message_id"), "10");
  const audio = audioCall!.form!.get("audio") as File;
  assert.ok(audio instanceof Blob);
  assert.equal(audio.type, "audio/wav");
  assert.equal(audio.name, "reply.wav");
  assert.equal(h.calls.filter((call) => call.method === "sendMessage").length, 0, "voice_only 不发文本");
  // 语音 + 文本：语音先发，文本不再重复引用
  await h.client.send({ channel: "hub-telegram", account: "default", peer: "direct:42", sessionId: "s", text: "原文本", deliveryId: "d2", replyTo: "10" } as any, { signal }, { text: "文字版", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  assert.equal(h.calls.filter((call) => call.method === "sendAudio").length, 2);
  const textCall = h.calls.find((call) => call.method === "sendMessage");
  assert.equal(textCall?.body?.text, "文字版");
  assert.equal("reply_to_message_id" in (textCall?.body ?? {}), false);
  h.client.stop();
});

test("TelegramClient 出站图片计划：sendPhoto multipart 上传，首张带引用，多页与文字版顺序正确", async () => {
  const h = telegramHarness({}, { batches: [] });
  const signal = new AbortController().signal;
  await h.client.send(
    { channel: "hub-telegram", account: "default", peer: "group:-1001:42", sessionId: "s", text: "原长文", deliveryId: "d", replyTo: "10" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: "UklGRg==", filename: "reply-1.png" }, { mime: "image/jpeg", base64: "AAAA" }], imageApplied: true },
  );
  let photos = h.calls.filter((call) => call.method === "sendPhoto");
  assert.equal(photos.length, 2);
  assert.equal(photos[0].form!.get("chat_id"), "-1001");
  assert.equal(photos[0].form!.get("reply_to_message_id"), "10");
  const firstPhoto = photos[0].form!.get("photo") as File;
  assert.ok(firstPhoto instanceof Blob);
  assert.equal(firstPhoto.type, "image/png");
  assert.equal(firstPhoto.name, "reply-1.png");
  assert.equal(photos[1].form!.get("reply_to_message_id"), null, "第二页不重复引用");
  assert.equal((photos[1].form!.get("photo") as File).name, "reply.jpg");
  assert.equal(h.calls.some((call) => call.method === "sendMessage"), false);
  // 图片 + 文字版：先图片（占引用），后文字（不重复引用）
  await h.client.send(
    { channel: "hub-telegram", account: "default", peer: "direct:42", sessionId: "s", text: "长文", deliveryId: "d2", replyTo: "10" } as any,
    { signal },
    { text: "文字版", images: [{ mime: "image/png", base64: "BBBB" }] },
  );
  photos = h.calls.filter((call) => call.method === "sendPhoto");
  assert.equal(photos.length, 3);
  assert.equal(photos[2].form!.get("reply_to_message_id"), "10");
  const textCall = h.calls.find((call) => call.method === "sendMessage");
  assert.equal(textCall?.body?.text, "文字版");
  assert.equal("reply_to_message_id" in (textCall?.body ?? {}), false);
  h.client.stop();
});

test("TelegramClient 未配置/停用/鉴权失败都上报状态且不泄露令牌", async () => {
  const missing = telegramHarness({ enabled: true, botToken: "x" }, {});
  // 直接构造残缺设置：不走 harness 的默认 token
  const env = fakeContext();
  const delivered: any[] = [];
  const reports: Array<{ state: string; detail: string }> = [];
  const child: any = { deliver: async () => ({ action: "dispatch" }), report: async (state: string, detail = "") => { reports.push({ state, detail }); } };
  const client = new TelegramClient({ settings: sanitize({ enabled: true, botToken: "" }), child, logger: { info() {}, warn() {}, error() {} }, signal: env.ctx.signal });
  await client.start();
  assert.equal(reports.at(-1)?.state, "error");
  assert.match(reports.at(-1)?.detail ?? "", /缺少 botToken/);
  client.stop();
  const disabled = new TelegramClient({ settings: sanitize({ enabled: false, botToken: "x" }), child, logger: { info() {}, warn() {}, error() {} }, signal: env.ctx.signal });
  await disabled.start();
  assert.equal(reports.at(-1)?.state, "disabled");
  missing.client.stop();

  const failing = telegramHarness({}, { batches: [], failGetMe: true });
  await failing.client.start();
  await waitFor(() => failing.reports.some((report) => report.state === "error"));
  const errorReport = failing.reports.find((report) => report.state === "error")!;
  assert.match(errorReport.detail, /Telegram getMe 失败：Unauthorized/);
  assert.equal(errorReport.detail.includes(SECRET), false);
  await waitFor(() => failing.reports.some((report) => report.state === "reconnecting"));
  failing.client.stop();
});

test("testTelegram 调 getMe 成功/失败并隐藏令牌", async () => {
  const okFetch = async () => jsonResponse({ ok: true, result: { id: 999, username: "mybot", first_name: "My" } });
  const ok = await testTelegram({ ...DEFAULTS, botToken: SECRET, apiBase: BASE }, okFetch);
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /@mybot/);
  const bad = await testTelegram({ ...DEFAULTS, botToken: SECRET, apiBase: BASE }, async () => jsonResponse({ ok: false, description: "Unauthorized" }, 401));
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  const missing = await testTelegram(sanitize({}));
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /缺少 botToken/);
});

test("Telegram 设置页：多账号卡片、密钥不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "tg-main", ...sanitize({ botToken: "TG-PAGE-SECRET-999" }) },
    { id: "tg-alt", ...sanitize({ botToken: "TG-PAGE-SECRET-888", pollTimeoutSec: 5 }) },
  ];
  const saved: any[] = [];
  registerTelegramPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "tg-main", state: "online", detail: "长轮询已连接", identity: "@mybot", permission: "full", persona: "active", registered: true, counts: { received: 2, dispatched: 1, dropped: 1, failed: 0 }, events: [], lastError: "" },
      { id: "tg-alt", state: "disabled", detail: "账号已停用", identity: "", permission: null, persona: null, registered: false, counts: { received: 0, dispatched: 0, dropped: 0, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "tg-main", detail: id === "tg-main" ? "连接成功：My（@mybot）· 999" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["Telegram", "账号 ID（唯一标识", "Bot Token", "Bot API 地址", "长轮询等待秒数", "保存全部账号并应用", "添加账号", "tg-main", "tg-alt"]) assert.ok(page.body.includes(label), "页面应包含：" + label);
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes("TG-PAGE-SECRET-999"), false);
  assert.equal(page.body.includes("TG-PAGE-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [
      { id: "tg-main", pollTimeoutSec: 10 },
      { id: "tg-alt", pollTimeoutSec: 5, botToken: "NEW-TG-PAGE-SECRET" },
    ] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].pollTimeoutSec, 10);
  assert.equal(accounts[0].botToken, "TG-PAGE-SECRET-999", "密钥未提交时保留原值");
  assert.equal(accounts[1].botToken, "NEW-TG-PAGE-SECRET");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "@mybot");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "tg-main" } });
  assert.equal(test.json.ok, true);
});
