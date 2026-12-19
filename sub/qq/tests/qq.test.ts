/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { QQClient, testConnection } from "../src/bot.ts";
import { DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerQQPage } from "../src/page.ts";
import { normalizeEvent } from "../src/onebot.ts";
import { bytesResponse, callHandler, fakeContext, fakeHub, fakeTimers, flush, FakeSocket, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

function harness(overrides: Record<string, any> = {}, fetchImpl?: any) {
  const settings = { ...DEFAULTS, selfId: "123456", ...overrides };
  const clock = fakeTimers();
  const sockets: FakeSocket[] = [];
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const revokes: Array<{ messageId: string; conversationId: string | undefined }> = [];
  const child: any = {
    deliver: async (event: any, options: any) => { delivered.push({ event, options }); return { action: "dispatch" }; },
    report: async (state: string, detail = "", identity = "") => { reports.push({ state, detail, identity }); },
    revoke: async (messageId: string, conversationId?: string) => { revokes.push({ messageId, conversationId }); return true; },
  };
  const client = new QQClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal,
    makeSocket: (url: string) => { const socket = new FakeSocket(); socket.url = url; sockets.push(socket); return socket; },
    timers: clock.timers, now: clock.now,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { client, sockets, delivered, reports, revokes, clock };
}

function answered(socket: FakeSocket): Set<number> {
  return new Set(socket.json().filter((item) => item.echo !== undefined).map((item) => item.echo));
}

/** 依次响应连接发出的动作；onAction 可决定返回值。 */
async function respondAll(socket: FakeSocket, dataFor: (action: string, params: any) => any = () => ({})) {
  const seen = answered(socket);
  for (let round = 0; round < 40; round += 1) {
    await flush();
    const pending = socket.json().filter((item) => item.echo !== undefined && !seen.has(item.echo));
    if (!pending.length) { await flush(); continue; }
    for (const item of pending) {
      seen.add(item.echo);
      socket.server({ status: "ok", retcode: 0, data: dataFor(item.action, item.params), echo: item.echo });
    }
  }
}

test("QQ 账号配置：旧单账号扁平配置迁移、accounts 列表、密钥合并与地址校验", () => {
  // 旧扁平配置（单账号）自动迁移成一个账号，ID 取旧 account/selfId/default
  const legacy = parseConfig({ wsUrl: " ws://127.0.0.1:3001/ ", accessToken: " secret ", selfId: "12345abc", account: "", reconnectMaxMs: 9999999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "12345");
  assert.equal(legacy.accounts[0].wsUrl, "ws://127.0.0.1:3001/");
  assert.equal(legacy.accounts[0].accessToken, "secret");
  assert.equal(legacy.accounts[0].selfId, "12345");
  assert.equal(legacy.accounts[0].reconnectMaxMs, 600000);
  assert.equal(parseConfig({ account: "stable", enabled: false }).accounts[0].id, "stable");
  assert.equal(parseConfig({}).accounts.length, 0, "空配置默认没有账号");
  // 新 accounts 列表：去重、忽略非法 ID、最多 20 个
  const parsed = parseConfig({ accounts: [
    { id: "qq-main", wsUrl: "ws://a/", accessToken: "t1", selfId: "1" },
    { id: "qq-main", wsUrl: "ws://dup/" },
    { id: "bad id", wsUrl: "ws://bad/" },
    ...Array.from({ length: 25 }, (_, i) => ({ id: "extra-" + i, wsUrl: "ws://x/" })),
  ] });
  assert.equal(parsed.accounts[0].id, "qq-main");
  assert.equal(parsed.accounts[0].wsUrl, "ws://a/");
  assert.equal(parsed.accounts.some((item) => item.id === "bad id"), false);
  assert.equal(parsed.accounts.length, 20);
  // 保存：旧账号密钥留空保持原值；新账号校验 ID/去重
  const merged = mergeAccounts(parsed.accounts.slice(0, 2), [
    { id: "qq-main", wsUrl: "ws://other:3001/" },
    { id: "qq-b", wsUrl: "ws://b/", accessToken: " tok2 " },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].accessToken, "t1", "留空保持原令牌");
  assert.equal(merged[0].wsUrl, "ws://other:3001/");
  assert.equal(merged[1].id, "qq-b");
  assert.equal(merged[1].accessToken, "tok2");
  assert.throws(() => mergeAccounts([], [{ id: "qq-main" }, { id: "qq-main" }]), /账号 ID 重复/);
  assert.throws(() => mergeAccounts([], [{ id: "bad id" }]), /账号 ID 无效/);
  assert.throws(() => mergeAccounts([], "x"), /accounts 必须是数组/);
  const redacted = redactAccounts(merged);
  assert.equal(redacted[0].accessToken, "saved");
  assert.equal(redacted[1].accessToken, "saved");
  assert.equal(configured(sanitize({ wsUrl: "ws://other:3001/" })).ok, true);
  assert.equal(configured(sanitize({ wsUrl: "http://bad host" })).ok, false);
});

test("OneBot 归一化：群 @ 机器人、图片段、mface、自己的消息过滤", () => {
  const raw = {
    post_type: "message", message_type: "group", group_id: 999, user_id: 200, message_id: 77, time: 1_700_000_000,
    sender: { nickname: "小明" },
    message: [
      { type: "at", data: { qq: "123456", name: "林华华" } },
      { type: "text", data: { text: " 看这个" } },
      { type: "image", data: { url: "https://example.test/a.png", file: "a.png" } },
      { type: "mface", data: { url: "https://example.test/b.png", file: "b.png" } },
    ],
  };
  const incoming = normalizeEvent(raw, { selfId: "123456", reportSelf: false });
  assert.ok(incoming);
  assert.equal(incoming!.kind, "group");
  assert.equal(incoming!.eventId, "77");
  assert.equal(incoming!.groupId, "999");
  assert.equal(incoming!.userId, "200");
  assert.equal(incoming!.nickname, "小明");
  assert.deepEqual(incoming!.atQq, ["123456"]);
  assert.equal(incoming!.images.length, 2);
  assert.match(incoming!.text, /@林华华/);
  assert.equal(normalizeEvent({ ...raw, user_id: 123456 }, { selfId: "123456" }), null, "自己的消息默认过滤");
  const cq = normalizeEvent({ post_type: "message", message_type: "private", user_id: 200, message_id: 8, time: 1, raw_message: "[CQ:at,qq=123456] hi", message: "[CQ:at,qq=123456] hi" }, { selfId: "123456" });
  assert.ok(cq);
  assert.equal(cq!.kind, "direct");
  assert.ok(cq!.atQq.includes("123456"));
});

test("QQClient 连接、get_login_info 与群消息按父插件约定归一化递送", async () => {
  const h = harness();
  await h.client.start();
  assert.equal(h.sockets.length, 1);
  const socket = h.sockets[0];
  socket.open();
  await flush();
  // 自动响应 get_login_info
  socket.server({ status: "ok", retcode: 0, data: { user_id: 123456, nickname: "小号" }, echo: socket.json().find((item) => item.action === "get_login_info")!.echo });
  await flush();
  assert.equal(h.client.login?.userId, "123456");
  assert.ok(h.reports.some((report) => report.state === "online" && report.identity === "小号（123456）"));
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 200, message_id: 77, time: 1_700_000_000,
    sender: { nickname: "小明" },
    message: [{ type: "at", data: { qq: "123456", name: "林华华" } }, { type: "text", data: { text: " 你好" } }],
  });
  await flush();
  assert.equal(h.delivered.length, 1);
  const event = h.delivered[0].event;
  assert.equal(event.kind, "group");
  assert.equal(event.conversationId, "999");
  assert.equal(event.senderId, "200");
  assert.equal(event.senderName, "小明");
  assert.equal(event.messageId, "77");
  assert.equal(event.mentioned, true);
  assert.equal(event.atMentioned, true);
  assert.equal(event.fromSelf, false);
  assert.equal(event.hasMedia, false);
  assert.equal(event.timestamp, 1_700_000_000_000);
  assert.equal(event.text, "@林华华 你好");
  // 自己发出的消息不再递给父插件
  socket.server({ post_type: "message", message_type: "private", user_id: 123456, message_id: 78, time: 1, message: [{ type: "text", data: { text: "self" } }] });
  await flush();
  assert.equal(h.delivered.length, 1);
  h.client.stop();
  assert.equal(socket.closedWith, 1000);
});

const LIMITS = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };

async function openClient(h: ReturnType<typeof harness>) {
  await h.client.start();
  const socket = h.sockets[0];
  socket.open();
  await flush();
  const loginEcho = socket.json().find((item) => item.action === "get_login_info")?.echo;
  if (loginEcho !== undefined) socket.server({ status: "ok", retcode: 0, data: { user_id: 123456, nickname: "小号" }, echo: loginEcho });
  await flush();
  return socket;
}

test("QQClient 群聊未 @ 时 mentioned=false；图片在父插件 collect 回调里下载并作为附件交出", async () => {
  const fetched: string[] = [];
  const fetchImpl = async (url: string) => {
    fetched.push(url);
    return new Response(PNG_1X1, { status: 200, headers: { "content-type": "image/png", "content-length": String(PNG_1X1.length) } });
  };
  const h = harness({}, fetchImpl);
  const socket = await openClient(h);
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 200, message_id: 79, time: 1_700_000_000,
    sender: { nickname: "小明" },
    message: [{ type: "image", data: { url: "https://example.test/a.png", file: "a.png" } }],
  });
  await flush();
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].event.mentioned, false);
  assert.equal(h.delivered[0].event.atMentioned, false);
  assert.equal(h.delivered[0].event.hasMedia, true);
  assert.equal(h.delivered[0].event.text, "");
  assert.equal(fetched.length, 0, "下载只发生在父插件 collect 后调用 collectAttachments 时");
  const attachments = await h.delivered[0].options.collectAttachments(LIMITS);
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.deepEqual(attachments[0].data, PNG_1X1);
  assert.deepEqual(fetched, ["https://example.test/a.png"]);
  h.client.stop();
});

test("QQClient 附件归一化：语音/文件/视频都交给父插件，视频在 limits.video 内下载字节", async () => {
  const fetched: string[] = [];
  const audioBytes = new TextEncoder().encode("RIFF-fake-wav");
  const fileBytes = new TextEncoder().encode("hello file");
  const videoBytes = new TextEncoder().encode("fake-mp4");
  const fetchImpl = async (url: string) => {
    fetched.push(url);
    if (url.endsWith("v.wav")) return bytesResponse(audioBytes, 200, { "content-length": String(audioBytes.length) });
    if (url.endsWith("note.txt")) return bytesResponse(fileBytes, 200, { "content-length": String(fileBytes.length) });
    if (url.endsWith("clip.mp4")) return bytesResponse(videoBytes, 200, { "content-length": String(videoBytes.length) });
    return new Response("not found", { status: 404 });
  };
  const h = harness({}, fetchImpl);
  const socket = await openClient(h);
  socket.server({
    post_type: "message", message_type: "private", user_id: 200, message_id: 80, time: 1_700_000_001,
    sender: { nickname: "小明" },
    message: [
      { type: "record", data: { url: "https://example.test/v.wav", file: "v.wav" } },
      { type: "file", data: { url: "https://example.test/note.txt", file: "note.txt", name: "note.txt", file_size: 10 } },
      { type: "video", data: { url: "https://example.test/clip.mp4", file: "clip.mp4" } },
    ],
  });
  await flush();
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].event.text, "", "媒体占位/转写由父插件统一生成");
  assert.equal(h.delivered[0].event.hasMedia, true);
  const attachments = await h.delivered[0].options.collectAttachments(LIMITS);
  assert.deepEqual(attachments.map((item: any) => item.kind), ["audio", "file", "video"]);
  assert.deepEqual(attachments[0].data, audioBytes);
  assert.equal(attachments[0].mime, "audio/wav");
  assert.equal(attachments[0].filename, "v.wav");
  assert.deepEqual(attachments[1].data, fileBytes);
  assert.equal(attachments[1].mime, "text/plain");
  assert.equal(attachments[1].filename, "note.txt");
  assert.equal(attachments[2].filename, "clip.mp4");
  assert.equal(attachments[2].mime, "video/mp4");
  assert.deepEqual(attachments[2].data, videoBytes);
  assert.deepEqual(fetched.sort(), ["https://example.test/clip.mp4", "https://example.test/note.txt", "https://example.test/v.wav"]);
  // video 上限为 0（或超过上限）时只传元数据、不下载
  const noVideo = await h.delivered[0].options.collectAttachments({ ...LIMITS, video: 0 });
  assert.equal(noVideo[2].kind, "video");
  assert.equal(noVideo[2].data, undefined);
  h.client.stop();
});

test("QQClient 出站 TTS 计划：voice_only 只发语音 record；voice+text 先语音后文本", async () => {
  const h = harness();
  await h.client.start();
  const socket = h.sockets[0];
  socket.open();
  await flush();
  const seen = answered(socket);
  const autoRespond = async () => {
    await flush();
    for (const item of socket.json()) {
      if (item.echo === undefined || seen.has(item.echo)) continue;
      if (item.action.startsWith("send_")) {
        seen.add(item.echo);
        socket.server({ status: "ok", retcode: 0, data: { message_id: 9000 + item.echo }, echo: item.echo });
      }
    }
  };
  const signal = new AbortController().signal;
  const voicePlan = { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true };
  const first = h.client.send({ channel: "hub-qq", account: "123456", peer: "direct:200", sessionId: "s", text: "原文本", deliveryId: "d1" } as any, { signal }, voicePlan);
  for (let i = 0; i < 6; i += 1) await autoRespond();
  await first;
  const sends = socket.json().filter((item) => item.action === "send_private_msg");
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].params.message, [{ type: "record", data: { file: "base64://UklGRg==" } }]);
  const both = h.client.send({ channel: "hub-qq", account: "123456", peer: "direct:200", sessionId: "s", text: "原文本", deliveryId: "d2", replyTo: "77" } as any, { signal }, { text: "文字版", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  for (let i = 0; i < 8; i += 1) await autoRespond();
  await both;
  const all = socket.json().filter((item) => item.action === "send_private_msg");
  assert.equal(all.length, 3);
  assert.equal(all[1].params.message[0].type, "record");
  assert.deepEqual(all[2].params.message, [{ type: "text", data: { text: "文字版" } }]);
  h.client.stop();
});

test("QQClient 出站图片计划：base64 转 image 段，首条带引用；多页与文字版顺序正确", async () => {
  const h = harness();
  await h.client.start();
  const socket = h.sockets[0];
  socket.open();
  await flush();
  const seen = answered(socket);
  const autoRespond = async () => {
    await flush();
    for (const item of socket.json()) {
      if (item.echo === undefined || seen.has(item.echo)) continue;
      if (item.action.startsWith("send_")) {
        seen.add(item.echo);
        socket.server({ status: "ok", retcode: 0, data: { message_id: 9000 + item.echo }, echo: item.echo });
      }
    }
  };
  const signal = new AbortController().signal;
  const pending = h.client.send(
    { channel: "hub-qq", account: "123456", peer: "group:999:200", sessionId: "s", text: "原长文", deliveryId: "d1", replyTo: "77" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: "UklGRg==", filename: "reply-1.png" }, { mime: "image/png", base64: "AAAA", filename: "reply-2.png" }], imageApplied: true },
  );
  for (let i = 0; i < 8; i += 1) await autoRespond();
  await pending;
  let sends = socket.json().filter((item) => item.action === "send_group_msg");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].params.message, [
    { type: "reply", data: { id: "77" } },
    { type: "image", data: { file: "base64://UklGRg==" } },
  ]);
  assert.deepEqual(sends[1].params.message, [{ type: "image", data: { file: "base64://AAAA" } }]);
  // keepText：图片先发并占用引用，文字随后不再重复引用
  const keep = h.client.send(
    { channel: "hub-qq", account: "123456", peer: "direct:200", sessionId: "s", text: "文字版", deliveryId: "d2", replyTo: "88" } as any,
    { signal },
    { text: "文字版", images: [{ mime: "image/png", base64: "BBBB" }] },
  );
  for (let i = 0; i < 8; i += 1) await autoRespond();
  await keep;
  sends = socket.json().filter((item) => item.action === "send_private_msg");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].params.message, [
    { type: "reply", data: { id: "88" } },
    { type: "image", data: { file: "base64://BBBB" } },
  ]);
  assert.deepEqual(sends[1].params.message, [{ type: "text", data: { text: "文字版" } }]);
  h.client.stop();
});

test("QQClient 出站：reply 段只在首段、长文本切分、私聊/群聊动作正确", async () => {
  const h = harness();
  await h.client.start();
  const socket = h.sockets[0];
  socket.open();
  await flush();
  const loginEcho = socket.json().find((item) => item.action === "get_login_info")?.echo;
  if (loginEcho !== undefined) socket.server({ status: "ok", retcode: 0, data: { user_id: 123456, nickname: "小号" }, echo: loginEcho });
  await flush();
  const seen = answered(socket);
  const autoRespond = async () => {
    await flush();
    for (const item of socket.json()) {
      if (item.echo === undefined || seen.has(item.echo)) continue;
      if (item.action.startsWith("send_")) {
        seen.add(item.echo);
        socket.server({ status: "ok", retcode: 0, data: { message_id: 9000 + item.echo }, echo: item.echo });
      }
    }
  };
  const text = "a".repeat(7000);
  const promise = h.client.send({ channel: "hub-qq", account: "123456", peer: "direct:200", sessionId: "s", text, deliveryId: "d", replyTo: "55" } as any, { signal: new AbortController().signal });
  for (let i = 0; i < 12; i += 1) await autoRespond();
  await promise;
  const sends = socket.json().filter((item) => item.action === "send_private_msg");
  assert.equal(sends.length, 3);
  assert.equal(sends[0].params.user_id, 200);
  assert.deepEqual(sends[0].params.message[0], { type: "reply", data: { id: "55" } });
  assert.equal(sends[0].params.message[1].data.text.length, 3000);
  assert.equal(sends[1].params.message[0].type, "text", "后续分段不再引用");
  assert.equal(sends[2].params.message[0].data.text.length, 1000);
  // 群聊 peer（带成员后缀）仍发到群号
  const groupPromise = h.client.send({ channel: "hub-qq", account: "123456", peer: "group:999:200", sessionId: "s", text: "群回复", deliveryId: "d2" } as any, { signal: new AbortController().signal });
  for (let i = 0; i < 6; i += 1) await autoRespond();
  await groupPromise;
  const groupSend = socket.json().find((item) => item.action === "send_group_msg");
  assert.ok(groupSend);
  assert.equal(groupSend.params.group_id, 999);
  assert.equal(groupSend.params.message[0].data.text, "群回复");
  await assert.rejects(() => h.client.send({ channel: "hub-qq", account: "123456", peer: "bad-peer", text: "x" } as any, { signal: new AbortController().signal }), /peer 格式无效/);
  h.client.stop();
});

test("QQ 群触发增强：回复 Bot 视作 @（get_msg 或已发消息 ID）、开头称呼昵称、quote/replyTo 透传", async () => {
  const h = harness();
  const socket = await openClient(h);
  // 1) 回复 Bot 的消息：get_msg 查到 sender 为 Bot，同时带引用摘要
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 200, message_id: 81, time: 1_700_000_000,
    sender: { nickname: "小明" },
    message: [{ type: "reply", data: { id: "555" } }, { type: "text", data: { text: "继续刚才的" } }],
  });
  await flush();
  const ask = socket.json().filter((item) => item.action === "get_msg").at(-1);
  assert.ok(ask, "回复消息时调用 get_msg 读取被引用消息");
  socket.server({
    status: "ok", retcode: 0, echo: ask!.echo,
    data: { message_id: 555, sender: { user_id: 123456, nickname: "小号" }, message: [{ type: "text", data: { text: "机器人上一条" } }] },
  });
  await flush();
  assert.equal(h.delivered.length, 1);
  const replyEvent = h.delivered[0].event;
  assert.equal(replyEvent.mentioned, true, "回复 Bot 消息归一为 mentioned");
  assert.equal(replyEvent.atMentioned, false, "回复 Bot 消息不算明确 @，不固定引用");
  assert.equal(replyEvent.replyTo, "555");
  assert.equal(replyEvent.quote.messageId, "555");
  assert.equal(replyEvent.quote.senderId, "123456");
  assert.equal(replyEvent.quote.text, "机器人上一条");
  assert.equal(replyEvent.text, "继续刚才的");

  // 2) 回复自己发出的消息：即使 get_msg 失败，也凭已记录的 sent message_id 识别为 @
  const seen = answered(socket);
  const sendPromise = h.client.send({ channel: "hub-qq", account: "123456", peer: "group:999:200", sessionId: "s", text: "回复", deliveryId: "d1" } as any, { signal: new AbortController().signal });
  await flush();
  for (const item of socket.json()) {
    if (item.echo !== undefined && !seen.has(item.echo) && item.action === "send_group_msg") {
      seen.add(item.echo);
      socket.server({ status: "ok", retcode: 0, data: { message_id: 777 }, echo: item.echo });
    }
  }
  await sendPromise;
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 201, message_id: 82, time: 1_700_000_001,
    sender: { nickname: "小红" },
    message: [{ type: "reply", data: { id: "777" } }, { type: "text", data: { text: "对" } }],
  });
  await flush();
  const ask2 = socket.json().filter((item) => item.action === "get_msg").at(-1);
  socket.server({ status: "failed", retcode: 100, wording: "get_msg not supported", echo: ask2!.echo });
  await flush();
  assert.equal(h.delivered.length, 2);
  assert.equal(h.delivered[1].event.mentioned, true, "回复自己刚发出的消息也视作 @");
  assert.equal(h.delivered[1].event.atMentioned, false);
  assert.equal(h.delivered[1].event.replyTo, "777");
  assert.equal(h.delivered[1].event.quote, undefined, "get_msg 失败不影响入站");

  // 3) 开头称呼 Bot 昵称：命中为 @，仅前缀相似不算
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 202, message_id: 83, time: 1_700_000_002,
    sender: { nickname: "小刚" },
    message: [{ type: "text", data: { text: "小号 你好" } }],
  });
  await flush();
  assert.equal(h.delivered[2].event.mentioned, true);
  assert.equal(h.delivered[2].event.atMentioned, false, "开头称呼触发不算明确 @");
  assert.equal(h.delivered[2].event.text, "小号 你好");
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 202, message_id: 84, time: 1_700_000_003,
    sender: { nickname: "小刚" },
    message: [{ type: "text", data: { text: "小号角 你好" } }],
  });
  await flush();
  assert.equal(h.delivered[3].event.mentioned, false);
  // 4) reply 段自带发送者 QQ 时无需 get_msg 也能识别
  const before = socket.json().filter((item) => item.action === "get_msg").length;
  socket.server({
    post_type: "message", message_type: "group", group_id: 999, user_id: 203, message_id: 85, time: 1_700_000_004,
    sender: { nickname: "小美" },
    message: [{ type: "reply", data: { id: "888", qq: "123456" } }, { type: "text", data: { text: "嗯" } }],
  });
  await flush();
  const ask3 = socket.json().filter((item) => item.action === "get_msg").at(-1);
  if (ask3 && socket.json().filter((item) => item.action === "get_msg").length > before) {
    socket.server({ status: "failed", retcode: 100, echo: ask3.echo });
    await flush();
  }
  assert.equal(h.delivered[4].event.mentioned, true);
  assert.equal(h.delivered[4].event.atMentioned, false);

  // 5) 撤回通知转交父插件清理票据/历史
  socket.server({ post_type: "notice", notice_type: "group_recall", group_id: 999, user_id: 200, operator_id: 200, message_id: 81 });
  await flush();
  assert.deepEqual(h.revokes.at(-1), { messageId: "81", conversationId: "999" });
  socket.server({ post_type: "notice", notice_type: "friend_recall", user_id: 200, message_id: 90 });
  await flush();
  assert.deepEqual(h.revokes.at(-1), { messageId: "90", conversationId: undefined });

  // 6) 群文件/群空间上传通知默认不进入入站消息、不自动下载或缓存（除非 LLM 后续主动要求保存）
  const deliveredBeforeUpload = h.delivered.length;
  const requestsBeforeUpload = socket.json().length;
  socket.server({
    post_type: "notice", notice_type: "group_upload", group_id: 999, user_id: 200,
    file: { id: "group-file-1", name: "群文件.txt", size: 18, busid: 102 },
  });
  await flush();
  assert.equal(h.delivered.length, deliveredBeforeUpload, "group_upload 不触发入站派发/采集/缓存");
  assert.equal(socket.json().length, requestsBeforeUpload, "group_upload 不触发 get_file 等下载动作");
  h.client.stop();
});

test("QQClient 未配置地址时上报 error；停用后上报 disabled；停止后 stop 幂等", async () => {
  const bad = harness({ wsUrl: "ftp://bad" });
  await bad.client.start();
  assert.equal(bad.reports.at(-1)?.state, "error");
  assert.match(bad.reports.at(-1)?.detail ?? "", /WebSocket 地址无效/);
  bad.client.stop();
  bad.client.stop();
  const disabled = harness({ enabled: false });
  await disabled.client.start();
  assert.equal(disabled.reports.at(-1)?.state, "disabled");
  disabled.client.stop();
});

test("QQ 设置页：多账号卡片、密钥不回显、保存/状态/测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  const saved: any[] = [];
  let accounts = [
    { id: "qq-main", ...sanitize({ wsUrl: "ws://127.0.0.1:3001/", accessToken: "QQ-SECRET-TOKEN-123", selfId: "123456" }) },
    { id: "qq-alt", ...sanitize({ wsUrl: "ws://127.0.0.1:3002/", accessToken: "QQ-SECRET-TOKEN-456", selfId: "654321" }) },
  ];
  registerQQPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({
      accounts: [
        { id: "qq-main", state: "online", detail: "已连接", identity: "小号（123456）", permission: "ask", persona: "active", registered: true, counts: { received: 1, dispatched: 1, dropped: 0, failed: 0 }, events: [], lastError: "" },
        { id: "qq-alt", state: "error", detail: "连接失败", identity: "", permission: "full", persona: "work", registered: true, counts: { received: 0, dispatched: 0, dropped: 0, failed: 0 }, events: [], lastError: "boom" },
      ],
      events: [{ at: "2026-01-01T00:00:00.000Z", kind: "reply", who: "200", text: "hi", ok: true, account: "qq-main" }],
    }),
    test: async (id) => ({ ok: id === "qq-main", detail: id === "qq-main" ? "连接成功：小号（123456）" : "账号不存在" }),
  });
  assert.equal(env.pages.length, 1);
  assert.equal(env.pages[0].path, "/plugins/channels-hub/qq/");
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["QQ（OneBot 11）", "账号 ID（唯一标识", "OneBot 正向 WebSocket 地址", "访问令牌（access_token）", "登录 QQ 号", "保存全部账号并应用", "添加账号", "测试已保存账号连接", "qq-main", "qq-alt"]) assert.ok(page.body.includes(label), "页面应包含：" + label);
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes("QQ-SECRET-TOKEN-123"), false, "页面不回显令牌");
  assert.equal(page.body.includes("QQ-SECRET-TOKEN-456"), false);
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts.length, 2);
  assert.equal(status.json.status.accounts[0].identity, "小号（123456）");
  assert.equal(status.json.status.accounts[1].persona, "work");
  assert.equal(status.json.status.events.length, 1);
  // 保存两个账号：qq-main 改了 wsUrl 且未提交密钥（保留原 token）；新账号 qq-new 带 token
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [
      { id: "qq-main", wsUrl: "ws://10.0.0.2:3001/", accessToken: "", enabled: false },
      { id: "qq-alt", wsUrl: "ws://127.0.0.1:3002/" },
      { id: "qq-new", wsUrl: "ws://127.0.0.1:3003/", accessToken: "NEW-TOKEN", enabled: true },
    ] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 3);
  assert.equal(accounts.length, 3);
  assert.equal(accounts[0].wsUrl, "ws://10.0.0.2:3001/");
  assert.equal(accounts[0].accessToken, "QQ-SECRET-TOKEN-123", "页面未提交密钥时服务端保留原值");
  assert.equal(accounts[1].accessToken, "QQ-SECRET-TOKEN-456");
  assert.equal(accounts[2].id, "qq-new");
  assert.equal(accounts[2].accessToken, "NEW-TOKEN");
  // 非法保存请求返回 400
  const bad = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, { body: { accounts: [{ id: "bad id" }] } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const testResult = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "qq-main" } });
  assert.deepEqual(testResult.json, { ok: true, detail: "连接成功：小号（123456）" });
  assert.equal(typeof testConnection, "function");
});
