/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { KookClient, decodeGatewayFrame, parseKookCard, safeError, testKook, type KookTimers } from "../src/bot.ts";
import { DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerKookPage } from "../src/page.ts";
import { FakeSocket, bytesResponse, callHandler, fakeContext, fakeHub, fakeTimers, flush, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "KOOK-BOT-TOKEN-555";
const BASE = "https://kook.test/api/v3";

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

const LIMITS = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };

test("KOOK 账号配置：旧单账号迁移、accounts 列表、Token 合并与合法 URL 收敛", () => {
  const legacy = parseConfig({ token: " " + SECRET + " ", account: " kook-main ", apiBase: BASE + "/", requestTimeoutMs: 999, heartbeatIntervalSec: 999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "kook-main");
  assert.equal(legacy.accounts[0].token, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].requestTimeoutMs, 2000);
  assert.equal(legacy.accounts[0].heartbeatIntervalSec, 120);
  assert.equal(parseConfig({ enabled: false }).accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);

  const parsed = parseConfig({ accounts: [
    { id: "k-a", token: "ta", apiBase: BASE },
    { id: "k-a", token: "dup" },
    { id: "bad id", token: "x" },
  ] });
  assert.equal(parsed.accounts.length, 1);
  const merged = mergeAccounts(parsed.accounts, [
    { id: "k-a", heartbeatIntervalSec: 15, token: "" },
    { id: "k-b", token: "tb", apiBase: BASE },
  ]);
  assert.equal(merged[0].token, "ta", "留空保持原令牌");
  assert.equal(merged[0].heartbeatIntervalSec, 15);
  assert.equal(merged[1].token, "tb");
  assert.equal(redactAccounts(merged)[0].token, "saved");
  assert.throws(() => mergeAccounts([], [{ id: "k-a" }, { id: "k-a" }]), /账号 ID 重复/);
  assert.equal(configured(sanitize({})).ok, false);
  assert.match(configured(sanitize({})).reason ?? "", /缺少 token/);
  assert.equal(configured(sanitize({ token: "bad token" })).ok, false);
  assert.equal(configured(merged[1]).ok, true);
  assert.equal(sanitize({ apiBase: "ftp://bad" }).apiBase, DEFAULTS.apiBase);
  assert.equal(safeError(new Error("url failed for " + SECRET), SECRET).includes(SECRET), false);
});

test("KOOK 帧解码与卡片解析：zlib 压缩帧、明文帧、文本/图片/文件/音频模块与按钮文本", () => {
  const payload = JSON.stringify({ s: 1, d: { code: 0, session_id: "abc" } });
  assert.equal(decodeGatewayFrame(payload), payload);
  const compressed = new Uint8Array(deflateSync(Buffer.from(payload, "utf8")));
  assert.equal(decodeGatewayFrame(compressed.buffer), payload);
  assert.equal(decodeGatewayFrame(Buffer.from(payload, "utf8")), payload);
  assert.equal(decodeGatewayFrame(null), null);

  const card = JSON.stringify([{
    theme: "primary",
    modules: [
      { type: "header", text: { type: "plain-text", content: "标题" } },
      { type: "section", text: { type: "kmarkdown", content: "正文" } },
      { type: "image-group", elements: [{ type: "image", src: "https://img.test/a.png" }] },
      { type: "file", src: "https://cdn.test/f.pdf", title: "说明.pdf" },
      { type: "audio", src: "https://cdn.test/a.wav", title: "声音" },
      { type: "action-group", elements: [{ type: "button", text: "按钮" }] },
    ],
  }]);
  const parsed = parseKookCard(card);
  assert.equal(parsed.text, "标题\n正文\n按钮");
  assert.deepEqual(parsed.media.map((item) => item.kind), ["image", "file", "audio"]);
  assert.equal(parsed.media[1].filename, "说明.pdf");
  const plain = parseKookCard("普通文本卡片内容");
  assert.equal(plain.text, "普通文本卡片内容");
  assert.equal(plain.media.length, 0);
  const empty = parseKookCard(JSON.stringify([{ modules: [{ type: "divider" }] }]));
  assert.equal(empty.text, "[卡片消息]");
  assert.equal(empty.media.length, 0);
  const badJson = parseKookCard("[not-json");
  assert.equal(badJson.text, "[not-json");
});

function kookHarness(overrides: Record<string, any> = {}, options: { failMe?: boolean; failVoiceUpload?: boolean; timers?: KookTimers; sleep?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), token: (overrides.token ?? SECRET), apiBase: (overrides.apiBase ?? BASE) };
  const calls: Array<{ method: string; path: string; url: string; query: Record<string, string>; body: any; headers: Record<string, string>; form?: FormData | null }> = [];
  const sockets: FakeSocket[] = [];
  const socketUrls: string[] = [];
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const revokeCalls: any[] = [];
  const controller = new AbortController();
  const state = { assetCount: 0, meCount: 0 };
  const fetchImpl = async (url: string, init: any = {}): Promise<Response> => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => { query[key] = value; });
    if (parsed.hostname === "cdn.test" || parsed.hostname === "img.test") return bytesResponse(PNG_1X1);
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    let body: any = {};
    if (!isForm && typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = {}; } }
    calls.push({ method: init.method ?? "GET", path, url, query, body, headers: init.headers ?? {}, form: isForm ? init.body : null });
    if (path === "/api/v3/user/me") {
      state.meCount += 1;
      if (options.failMe) return jsonResponse({ code: 40100, message: "bad token " + SECRET });
      return jsonResponse({ code: 0, message: "success", data: { id: "BOTKOOK", username: "kookbot", nickname: "KookBot", identify_num: "1234" } });
    }
    if (path === "/api/v3/gateway/index") {
      const gatewayUrl = query.resume === "1" ? "wss://kook-ws.test/resume" : "wss://kook-ws.test/gateway";
      return jsonResponse({ code: 0, message: "success", data: { url: gatewayUrl } });
    }
    if (path === "/api/v3/asset/create") {
      const form = init.body as FormData;
      const file = form.get("file") as File | null;
      if (options.failVoiceUpload && file && file.name.startsWith("reply.")) {
        return jsonResponse({ code: 40000, message: "voice upload rejected" });
      }
      state.assetCount += 1;
      return jsonResponse({ code: 0, message: "success", data: { url: "https://cdn.test/asset/" + state.assetCount } });
    }
    if (path === "/api/v3/message/create" || path === "/api/v3/direct-message/create") {
      return jsonResponse({ code: 0, message: "success", data: { msg_id: "sent-" + calls.length, msg_timestamp: 1_700_000_000_000 } });
    }
    return jsonResponse({ code: 404, message: "not found", data: {} }, 404);
  };
  const makeSocket = (url: string) => {
    const socket = new FakeSocket();
    socketUrls.push(url);
    sockets.push(socket);
    return socket;
  };
  const sleep = options.sleep ?? ((_ms: number, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
    if (signal.aborted) { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  }));
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (stateName: string, detail = "", identity = "") => { reports.push({ state: stateName, detail, identity }); },
    revoke: async (messageId: string, conversationId?: string) => { revokeCalls.push({ messageId, conversationId }); return true; },
  };
  const client = new KookClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: controller.signal,
    fetch: fetchImpl, makeSocket, ...(options.timers ? { timers: options.timers } : {}), sleep, now: () => 1_700_000_000_000,
  });
  return { client, calls, sockets, socketUrls, delivered, reports, revokeCalls, controller, state, settings };
}

test("KOOK Gateway 入站：/user/me → /gateway/index → Hello 上线 → KMarkdown/群 @/卡片/图片/文件/单聊/撤回清理", async () => {
  const h = kookHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  assert.equal(h.socketUrls[0], "wss://kook-ws.test/gateway");
  const meCall = h.calls.find((call) => call.path === "/api/v3/user/me")!;
  assert.equal(meCall.headers.Authorization, "Bot " + SECRET);
  const gwCall = h.calls.find((call) => call.path === "/api/v3/gateway/index")!;
  assert.equal(gwCall.query.compress, "0");
  const socket = h.sockets[0];
  socket.open();
  socket.server({ s: 1, d: { code: 0, session_id: "SESS1" } });
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  assert.equal(h.reports.find((report) => report.state === "online")!.identity, "kookbot#1234 · BOTKOOK");

  const author = { id: "U1", username: "alice", nickname: "Alice", bot: false };
  socket.server({ s: 0, sn: 1, d: {
    channel_type: "GROUP", type: 9, target_id: "CH1", author_id: "U1", content: "(met)BOTKOOK(met) /help", msg_id: "m1", msg_timestamp: 1_700_000_000_000,
    extra: {
      type: 9, author, mention: ["BOTKOOK"], kmarkdown: { raw_content: "@kookbot /help" },
      quote: { id: "q1", type: 9, content: "上一条", author: { id: "U2", username: "bob", nickname: "Bob" } },
    },
  } });
  await waitFor(() => h.delivered.length === 1);
  const group = h.delivered[0].event;
  assert.equal(group.kind, "group");
  assert.equal(group.conversationId, "CH1");
  assert.equal(group.senderId, "U1");
  assert.equal(group.senderName, "Alice");
  assert.equal(group.messageId, "m1");
  assert.equal(group.text, "/help");
  assert.equal(group.mentioned, true);
  assert.equal(group.atMentioned, true);
  assert.equal(group.hasMedia, false);
  assert.equal(group.replyTo, "q1");
  assert.deepEqual(group.quote, { messageId: "q1", senderId: "U2", senderName: "Bob", text: "上一条" });

  // 未 @ 机器人的群消息：保留 @ 其它人文本，mentioned=false
  socket.server({ s: 0, sn: 2, d: {
    channel_type: "GROUP", type: 9, target_id: "CH1", author_id: "U2", content: "hi (met)OTHER(met)", msg_id: "m2", msg_timestamp: 1_700_000_000_001,
    extra: { type: 9, author: { ...author, id: "U2", nickname: "Bob" }, mention: ["OTHER"], kmarkdown: { raw_content: "hi @Other" } },
  } });
  await waitFor(() => h.delivered.length === 2);
  assert.equal(h.delivered[1].event.mentioned, false);
  assert.equal(h.delivered[1].event.atMentioned, false);
  assert.equal(h.delivered[1].event.text, "hi @Other");

  // 开头称呼机器人昵称也视作 @，并清理开头称呼
  socket.server({ s: 0, sn: 3, d: {
    channel_type: "GROUP", type: 9, target_id: "CH1", author_id: "U1", content: "(met)KookBot(met) 在吗", msg_id: "m3", msg_timestamp: 1_700_000_000_002,
    extra: { type: 9, author, mention: [], kmarkdown: { raw_content: "@KookBot 在吗" } },
  } });
  await waitFor(() => h.delivered.length === 3);
  assert.equal(h.delivered[2].event.mentioned, true);
  assert.equal(h.delivered[2].event.atMentioned, false, "开头称呼机器人昵称不算明确 @，不固定引用");
  assert.equal(h.delivered[2].event.text, "在吗");

  // 图片消息：hasMedia=true，collect 阶段下载字节
  socket.server({ s: 0, sn: 4, d: { channel_type: "PERSON", type: 2, target_id: "BOTKOOK", author_id: "U1", content: "https://cdn.test/img.png", msg_id: "m4", msg_timestamp: 1_700_000_000_003, extra: { type: 2, author } } });
  await waitFor(() => h.delivered.length === 4);
  const imageEvent = h.delivered[3].event;
  assert.equal(imageEvent.kind, "direct");
  assert.equal(imageEvent.conversationId, "U1");
  assert.equal(imageEvent.hasMedia, true);
  assert.equal(imageEvent.text, "");
  const imageAttachments = await h.delivered[3].options.collectAttachments(LIMITS);
  assert.equal(imageAttachments.length, 1);
  assert.equal(imageAttachments[0].kind, "image");
  assert.deepEqual(imageAttachments[0].data, PNG_1X1);

  // 文件消息：文件名来自 extra.attachments.name
  socket.server({ s: 0, sn: 5, d: { channel_type: "PERSON", type: 4, target_id: "BOTKOOK", author_id: "U1", content: "https://cdn.test/note.txt", msg_id: "m5", msg_timestamp: 1_700_000_000_004, extra: { type: 4, author, attachments: { name: "note.txt" } } } });
  await waitFor(() => h.delivered.length === 5);
  const fileAttachments = await h.delivered[4].options.collectAttachments(LIMITS);
  assert.equal(fileAttachments[0].kind, "file");
  assert.equal(fileAttachments[0].filename, "note.txt");

  // 卡片消息：解析正文与图片资源
  const card = JSON.stringify([{ modules: [
    { type: "header", text: { type: "plain-text", content: "卡片标题" } },
    { type: "section", text: { type: "kmarkdown", content: "卡片正文" } },
    { type: "image-group", elements: [{ type: "image", src: "https://img.test/card.png" }] },
  ] }]);
  socket.server({ s: 0, sn: 6, d: { channel_type: "GROUP", type: 10, target_id: "CH1", author_id: "U1", content: card, msg_id: "m6", msg_timestamp: 1_700_000_000_005, extra: { type: 10, author } } });
  await waitFor(() => h.delivered.length === 6);
  assert.equal(h.delivered[5].event.text, "卡片标题\n卡片正文");
  assert.equal(h.delivered[5].event.hasMedia, true);
  const cardAttachments = await h.delivered[5].options.collectAttachments(LIMITS);
  assert.equal(cardAttachments[0].kind, "image");

  // 普通文本消息（type=1）+ @ 判定
  socket.server({ s: 0, sn: 7, d: { channel_type: "GROUP", type: 1, target_id: "CH1", author_id: "U1", content: "hello", msg_id: "m7", msg_timestamp: 1_700_000_000_006, extra: { type: 1, author, mention: [] } } });
  await waitFor(() => h.delivered.length === 7);
  assert.equal(h.delivered[6].event.text, "hello");
  assert.equal(h.delivered[6].event.mentioned, false);
  assert.equal(h.delivered[6].event.atMentioned, false);

  // 机器人自己的消息不派发
  socket.server({ s: 0, sn: 8, d: { channel_type: "GROUP", type: 9, target_id: "CH1", author_id: "BOTKOOK", content: "self", msg_id: "m8", msg_timestamp: 1_700_000_000_007, extra: { type: 9, author: { ...author, id: "BOTKOOK" } } } });
  await flush();
  assert.equal(h.delivered.length, 7);

  // 系统撤回事件：调用父插件 revoke 清理票据/历史
  socket.server({ s: 0, sn: 9, d: { channel_type: "GROUP", type: 255, target_id: "CH1", author_id: "U1", content: "{}", msg_id: "", msg_timestamp: 1_700_000_000_008, extra: { type: "deleted_message", body: { msg_id: "m1" } } } });
  await waitFor(() => h.revokeCalls.length === 1);
  assert.deepEqual(h.revokeCalls[0], { messageId: "m1", conversationId: "CH1" });
  h.client.stop();
  await flush();
});

test("KOOK 心跳与重连：定时 ping 携带最新 sn，断线后携带 resume/sn/session_id 恢复会话", async () => {
  const fake = fakeTimers(0);
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
    const handle = fake.timers.set(() => resolve(), ms);
    signal.addEventListener("abort", () => { fake.timers.clear(handle); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
  });
  const h = kookHarness({}, { timers: fake.timers, sleep });
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const first = h.sockets[0];
  first.open();
  first.server({ s: 1, d: { code: 0, session_id: "SESS1" } });
  await waitFor(() => h.reports.some((report) => report.state === "online"));

  await fake.advance(30_000);
  let pings = first.json().filter((frame) => frame.s === 2);
  assert.equal(pings.length, 1);
  assert.equal(pings[0].sn, 0);
  first.server({ s: 3 });
  first.server({ s: 0, sn: 42, d: null });
  await fake.advance(30_000);
  pings = first.json().filter((frame) => frame.s === 2);
  assert.equal(pings.length, 2);
  assert.equal(pings[1].sn, 42, "心跳携带最新事件 sn");

  // 模拟连接异常断开：report reconnecting → sleep 1s → resume 网关
  first.close(1006);
  await waitFor(() => h.reports.some((report) => report.state === "reconnecting"));
  await fake.advance(1000);
  await waitFor(() => h.sockets.length === 2);
  assert.equal(h.socketUrls[1], "wss://kook-ws.test/resume");
  const gateways = h.calls.filter((call) => call.path === "/api/v3/gateway/index");
  const resumeCall = gateways.at(-1)!;
  assert.equal(resumeCall.query.resume, "1");
  assert.equal(resumeCall.query.sn, "42");
  assert.equal(resumeCall.query.session_id, "SESS1");
  const second = h.sockets[1];
  second.open();
  second.server({ s: 6, d: { session_id: "SESS2" } });
  await waitFor(() => h.reports.some((report) => report.state === "online" && report.detail === "WebSocket 已恢复"));
  assert.equal(h.reports.at(-1)!.identity, "kookbot#1234 · BOTKOOK");
  h.client.stop();
  await flush();
});

test("KOOK 出站：频道/私聊 KMarkdown 切分与首条引用、图片与语音上传资源、语音失败回退文本", async () => {
  const h = kookHarness();
  const signal = new AbortController().signal;
  const text = "字".repeat(4100);
  await h.client.send({ channel: "hub-kook", account: "acc", peer: "group:CH1:U1", sessionId: "s", text, deliveryId: "d", replyTo: "m1" } as any, { signal });
  let channelSends = h.calls.filter((call) => call.path === "/api/v3/message/create");
  assert.equal(channelSends.length, 2);
  assert.equal(channelSends[0].body.target_id, "CH1");
  assert.equal(channelSends[0].body.type, 9);
  assert.equal(channelSends[0].body.content.length, 4000);
  assert.equal(channelSends[0].body.quote, "m1");
  assert.equal(channelSends[0].body.reply_msg_id, "m1");
  assert.equal(channelSends[1].body.content.length, 100);
  assert.equal("quote" in channelSends[1].body, false);
  assert.equal(channelSends[0].headers.Authorization, "Bot " + SECRET);

  await h.client.send({ channel: "hub-kook", account: "acc", peer: "direct:U1", sessionId: "s", text: "私聊回复", deliveryId: "d2", replyTo: "m2" } as any, { signal });
  const directSend = h.calls.filter((call) => call.path === "/api/v3/direct-message/create").at(-1)!;
  assert.equal(directSend.body.target_id, "U1");
  assert.equal(directSend.body.type, 9);
  assert.equal(directSend.body.content, "私聊回复");
  assert.equal(directSend.body.quote, "m2");
  assert.equal(directSend.body.reply_msg_id, "m2");

  // 图片：/asset/create multipart 上传 file → type=2 图片消息 content=远端 url，首条带引用
  const png = Buffer.from(PNG_1X1).toString("base64");
  await h.client.send(
    { channel: "hub-kook", account: "acc", peer: "group:CH1", sessionId: "s", text: "", deliveryId: "d3", replyTo: "m3" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: png, filename: "a.png" }], imageApplied: true },
  );
  const imageUpload = h.calls.filter((call) => call.path === "/api/v3/asset/create" && call.form).at(-1)!;
  const uploaded = imageUpload.form!.get("file") as File;
  assert.ok(uploaded instanceof Blob);
  assert.equal(uploaded.name, "a.png");
  assert.equal(uploaded.type, "image/png");
  channelSends = h.calls.filter((call) => call.path === "/api/v3/message/create");
  const imageSend = channelSends.at(-1)!;
  assert.equal(imageSend.body.type, 2);
  assert.match(imageSend.body.content, /^https:\/\/cdn\.test\/asset\//);
  assert.equal(imageSend.body.quote, "m3");
  assert.equal(imageSend.body.reply_msg_id, "m3");

  // 图片 + 配文：先图片（占引用），后文本（不重复引用）
  await h.client.send(
    { channel: "hub-kook", account: "acc", peer: "group:CH1", sessionId: "s", text: "配文", deliveryId: "d4", replyTo: "m4" } as any,
    { signal },
    { text: "配文", images: [{ mime: "image/png", base64: png, filename: "b.png" }] },
  );
  channelSends = h.calls.filter((call) => call.path === "/api/v3/message/create");
  assert.equal(channelSends.at(-2)!.body.type, 2);
  assert.equal(channelSends.at(-1)!.body.type, 9);
  assert.equal(channelSends.at(-2)!.body.quote, "m4");
  assert.equal("quote" in channelSends.at(-1)!.body, false);

  // 语音：上传 reply.wav（audio/wav）→ type=8 音频消息；voice_only 成功时不发文本
  const wavB64 = Buffer.from("RIFF....WAVEfmt ", "ascii").toString("base64");
  await h.client.send(
    { channel: "hub-kook", account: "acc", peer: "direct:U1", sessionId: "s", text: "原语音文本", deliveryId: "d5" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: wavB64 }, ttsApplied: true },
  );
  const voiceUpload = h.calls.filter((call) => call.path === "/api/v3/asset/create" && call.form).at(-1)!;
  const voiceFile = voiceUpload.form!.get("file") as File;
  assert.equal(voiceFile.name, "reply.wav");
  assert.equal(voiceFile.type, "audio/wav");
  const directSends = h.calls.filter((call) => call.path === "/api/v3/direct-message/create");
  const voiceSend = directSends.at(-1)!;
  assert.equal(voiceSend.body.type, 8);
  assert.match(voiceSend.body.content, /^https:\/\/cdn\.test\/asset\//);
  assert.equal(directSends.some((call) => call.body.type === 9 && call.body.content === "原语音文本"), false);

  // 语音上传失败：回退为原文本发送
  const failed = kookHarness({}, { failVoiceUpload: true });
  await failed.client.send(
    { channel: "hub-kook", account: "acc", peer: "direct:U1", sessionId: "s", text: "回退文本", deliveryId: "d6" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: wavB64 }, ttsApplied: true },
  );
  const fallback = failed.calls.filter((call) => call.path === "/api/v3/direct-message/create").at(-1)!;
  assert.equal(fallback.body.type, 9);
  assert.equal(fallback.body.content, "回退文本");
  assert.equal(failed.calls.some((call) => call.path === "/api/v3/asset/create" && call.form), true, "语音先尝试上传失败再回退");
  await assert.rejects(() => h.client.send({ channel: "hub-kook", account: "acc", peer: "bad-peer", text: "x" } as any, { signal }), /peer 格式无效/);
  h.client.stop();
  failed.client.stop();
});

test("KOOK 未配置/停用/认证失败上报状态且不泄露令牌，testKook 验证令牌", async () => {
  const controller = new AbortController();
  const reports: Array<{ state: string; detail: string }> = [];
  const child: any = { deliver: async () => ({ action: "dispatch" }), report: async (state: string, detail = "") => { reports.push({ state, detail }); }, revoke: async () => true };
  const logger = { info() {}, warn() {}, error() {} };
  const disabled = new KookClient({ settings: sanitize({ enabled: false, token: SECRET }), child, logger, signal: controller.signal });
  await disabled.start();
  assert.equal(reports.at(-1)?.state, "disabled");
  disabled.stop();
  const missing = new KookClient({ settings: sanitize({ enabled: true, token: "" }), child, logger, signal: controller.signal });
  await missing.start();
  assert.equal(reports.at(-1)?.state, "error");
  assert.match(reports.at(-1)?.detail ?? "", /缺少 token/);
  missing.stop();

  const failing = kookHarness({}, { failMe: true });
  await failing.client.start();
  await waitFor(() => failing.reports.some((report) => report.state === "error"));
  const errorReport = failing.reports.find((report) => report.state === "error")!;
  assert.match(errorReport.detail, /KOOK API GET \/user\/me 失败/);
  assert.equal(errorReport.detail.includes(SECRET), false, "错误信息不能泄露 token");
  await waitFor(() => failing.reports.some((report) => report.state === "reconnecting"));
  failing.client.stop();

  const ok = await testKook({ ...DEFAULTS, token: SECRET, apiBase: BASE }, (async () => jsonResponse({ code: 0, data: { id: "BOTKOOK", username: "kookbot", identify_num: "1234" } })) as any);
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /kookbot#1234 · BOTKOOK/);
  const bad = await testKook({ ...DEFAULTS, token: SECRET, apiBase: BASE }, (async () => jsonResponse({ code: 40100, message: "bad " + SECRET })) as any);
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  const missingConfig = await testKook(sanitize({}));
  assert.equal(missingConfig.ok, false);
  assert.match(missingConfig.detail, /缺少 token/);
});

test("KOOK 设置页：多账号卡片、Token 不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "kook-main", ...sanitize({ token: "KOOK-PAGE-SECRET-999" }) },
    { id: "kook-alt", ...sanitize({ token: "KOOK-PAGE-SECRET-888", heartbeatIntervalSec: 15 }) },
  ];
  const saved: any[] = [];
  registerKookPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "kook-main", state: "online", detail: "WebSocket 已连接", identity: "kookbot#1234 · BOTKOOK", permission: "full", persona: "active", registered: true, counts: { received: 2, dispatched: 1, dropped: 1, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "kook-main", detail: id === "kook-main" ? "连接成功：kookbot#1234 · BOTKOOK" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["KOOK", "账号 ID（唯一标识", "机器人 Token", "KOOK API 地址", "WebSocket 心跳间隔（秒", "保存全部账号并应用", "KOOK 开发者平台准备", "WebSocket 连接模式", "kook-main", "kook-alt"]) {
    assert.ok(page.body.includes(label), "页面应包含：" + label);
  }
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes("KOOK-PAGE-SECRET-999"), false);
  assert.equal(page.body.includes("KOOK-PAGE-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [
      { id: "kook-main", requestTimeoutMs: 9000 },
      { id: "kook-alt", requestTimeoutMs: 5000, token: "NEW-KOOK-PAGE-SECRET" },
    ] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].requestTimeoutMs, 9000);
  assert.equal(accounts[0].token, "KOOK-PAGE-SECRET-999", "令牌未提交时保留原值");
  assert.equal(accounts[1].token, "NEW-KOOK-PAGE-SECRET");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "kookbot#1234 · BOTKOOK");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "kook-main" } });
  assert.equal(test.json.ok, true);
  const channel = await callHandler(env.apis.find((api) => api.path.endsWith("api/channel-enabled"))!.handler, { body: { enabled: false } });
  assert.equal(channel.json.ok, true);
});
