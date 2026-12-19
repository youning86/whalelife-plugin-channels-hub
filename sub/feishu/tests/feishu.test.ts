/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { FeishuClient, parseFeishuMessage, safeError, testFeishu } from "../src/bot.ts";
import { DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { decodeFrame, encodeFrame, headerValue } from "../src/proto.ts";
import { registerFeishuPage } from "../src/page.ts";
import { bytesResponse, callHandler, fakeContext, fakeHub, fakeTimers, flush, FakeSocket, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "FEISHU-APP-SECRET-999";
const BASE = "https://feishu.test";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

test("飞书账号配置：旧单账号迁移、accounts 列表与密钥合并", () => {
  const legacy = parseConfig({ appId: " cli_1 ", appSecret: " " + SECRET + " ", apiBase: BASE + "/", account: "", requestTimeoutMs: 99999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "cli_1");
  assert.equal(legacy.accounts[0].appId, "cli_1");
  assert.equal(legacy.accounts[0].appSecret, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].requestTimeoutMs, 60000);
  assert.equal(parseConfig({ appId: "", enabled: false }).accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);
  const parsed = parseConfig({ accounts: [{ id: "fs-a", appId: "cli_a", appSecret: "sec-a" }, { id: "fs-a", appSecret: "dup" }, { id: "bad id" }] });
  assert.equal(parsed.accounts.length, 1);
  const merged = mergeAccounts(parsed.accounts, [{ id: "fs-a", requestTimeoutMs: 8000 }, { id: "fs-b", appId: "cli_b", appSecret: "sec-b" }]);
  assert.equal(merged[0].appSecret, "sec-a");
  assert.equal(merged[0].requestTimeoutMs, 8000);
  assert.equal(merged[1].appSecret, "sec-b");
  assert.equal(redactAccounts(merged)[0].appSecret, "saved");
  assert.equal(sanitize({ apiBase: "ftp://bad" }).apiBase, DEFAULTS.apiBase);
  assert.equal(configured(sanitize({})).ok, false);
  assert.match(configured(sanitize({})).reason ?? "", /缺少 App ID/);
  assert.equal(configured({ ...merged[0], appSecret: "" }).ok, false);
  assert.equal(configured(merged[0]).ok, true);
});

test("pbbp2 Frame protobuf 编解码与 lark-oapi 字节一致", () => {
  const encoded = encodeFrame({
    seqId: 7, logId: 9, service: 3, method: 1,
    headers: [{ key: "type", value: "event" }, { key: "message_id", value: "m1" }],
    payload: encoder.encode('{"a":1}'),
  });
  const hex = Buffer.from(encoded).toString("hex");
  assert.equal(hex, "08071009180320012a0d0a047479706512056576656e742a100a0a6d6573736167655f696412026d3142077b2261223a317d");
  const frame = decodeFrame(encoded);
  assert.equal(frame.seqId, 7);
  assert.equal(frame.logId, 9);
  assert.equal(frame.service, 3);
  assert.equal(frame.method, 1);
  assert.deepEqual(frame.headers, [{ key: "type", value: "event" }, { key: "message_id", value: "m1" }]);
  assert.equal(decoder.decode(frame.payload), '{"a":1}');
  assert.equal(headerValue(frame, "type"), "event");
  assert.equal(headerValue(frame, "missing"), "");
  // 响应帧往返
  const ack = decodeFrame(encodeFrame({ ...frame, headers: [...frame.headers, { key: "biz_rt", value: "3" }], payload: encoder.encode('{"code":200}') }));
  assert.equal(headerValue(ack, "biz_rt"), "3");
  assert.equal(decoder.decode(ack.payload), '{"code":200}');
  assert.throws(() => decodeFrame(Uint8Array.from([0x80])));
});

test("飞书消息解析：text mention（自己/他人）、post 富文本+图片、image、占位类型", () => {
  const mentions = [
    { key: "@_user_1", id: { open_id: "bot1" }, name: "小助手" },
    { key: "@_user_2", id: { open_id: "u2" }, name: "张三" },
  ];
  let parsed = parseFeishuMessage({ message_type: "text", content: JSON.stringify({ text: "@_user_1 @_user_2 你好" }), mentions }, "bot1", "小助手");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "@张三 你好");
  parsed = parseFeishuMessage({ message_type: "text", content: { text: "@_user_1" }, mentions }, "bot1", "小助手");
  assert.equal(parsed.text, "");
  assert.equal(parsed.mentioned, true);
  parsed = parseFeishuMessage({ message_type: "text", content: { text: "@_user_2 hi" }, mentions }, "bot1", "小助手");
  assert.equal(parsed.mentioned, false);
  assert.equal(parsed.text, "@张三 hi");
  // 通过名字回退识别自己（拿不到 open_id 时）
  parsed = parseFeishuMessage({ message_type: "text", content: { text: "@_user_1 hi" }, mentions: [{ key: "@_user_1", id: {}, name: "小助手" }] }, "", "小助手");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "hi");

  const postContent = JSON.stringify({
    zh_cn: {
      title: "标题",
      content: [
        [{ tag: "text", text: "第一段 " }, { tag: "at", user_id: "bot1", user_name: "小助手" }, { tag: "a", text: "链接", href: "https://x" }],
        [{ tag: "img", image_key: "img1" }, { tag: "text", text: "说明" }],
      ],
    },
  });
  parsed = parseFeishuMessage({ message_type: "post", content: postContent, mentions: [] }, "bot1", "小助手");
  assert.equal(parsed.mentioned, true);
  assert.deepEqual(parsed.imageKeys, ["img1"]);
  assert.equal(parsed.hasMedia, true);
  assert.equal(parsed.text, "标题\n第一段 链接(https://x)\n说明");

  parsed = parseFeishuMessage({ message_type: "image", content: JSON.stringify({ image_key: "img2" }) }, "bot1", "小助手");
  assert.equal(parsed.text, "");
  assert.deepEqual(parsed.imageKeys, ["img2"]);
  assert.equal(parsed.hasMedia, true);

  // 文件/音频/视频已归一为原始附件交给父插件处理，不再由子插件写占位词
  const fileParsed = parseFeishuMessage({ message_type: "file", content: JSON.stringify({ file_key: "fk1", file_name: "note.txt" }) }, "bot1", "bot");
  assert.equal(fileParsed.text, "");
  assert.equal(fileParsed.hasMedia, true);
  assert.deepEqual(fileParsed.media, [{ kind: "file", key: "fk1", filename: "note.txt" }]);
  const audioParsed = parseFeishuMessage({ message_type: "audio", content: JSON.stringify({ file_key: "ak1", file_name: "voice.opus" }) }, "bot1", "bot");
  assert.equal(audioParsed.text, "");
  assert.deepEqual(audioParsed.media, [{ kind: "audio", key: "ak1", filename: "voice.opus" }]);
  const videoParsed = parseFeishuMessage({ message_type: "media", content: JSON.stringify({ file_key: "vk1", file_name: "clip.mp4" }) }, "bot1", "bot");
  assert.equal(videoParsed.text, "");
  assert.deepEqual(videoParsed.media, [{ kind: "video", key: "vk1", filename: "clip.mp4" }]);
  for (const [type, expected] of [["sticker", "[表情]"], ["interactive", "[卡片]"], ["share_chat", "[卡片]"], ["system", "[系统消息]"], ["unknown_type", "[消息]"]]) {
    assert.equal(parseFeishuMessage({ message_type: type, content: "{}" }, "bot1", "bot").text, expected, type);
  }
  // 非法 JSON 不抛错
  assert.deepEqual(parseFeishuMessage({ message_type: "text", content: "{bad" }, "bot1", "bot"), { text: "", mentioned: false, imageKeys: [], hasMedia: false, media: [] });
  assert.equal(safeError(new Error("secret " + SECRET), SECRET).includes(SECRET), false);
});

function feishuHarness(overrides: Record<string, any> = {}, options: { failToken?: boolean; sendResponses?: any[] } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), appId: overrides.appId ?? "cli_1", appSecret: overrides.appSecret ?? SECRET, apiBase: BASE };
  const clock = fakeTimers();
  const sockets: FakeSocket[] = [];
  const calls: Array<{ method: string; path: string; body: any; auth: string; form?: FormData | null }> = [];
  const sendResponses = [...(options.sendResponses ?? [])];
  const fetchImpl = async (url: string, init: any = {}) => {
    const parsed = new URL(url);
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const body = !isForm && init.body ? JSON.parse(String(init.body)) : null;
    const path = parsed.pathname + parsed.search;
    calls.push({ method: init.method ?? "GET", path, body, auth: String(init.headers?.Authorization ?? init.headers?.authorization ?? ""), form: isForm ? init.body : null });
    if (path === "/open-apis/auth/v3/tenant_access_token/internal") {
      if (options.failToken) return jsonResponse({ code: 10003, msg: "invalid app_secret" });
      const count = calls.filter((call) => call.path === "/open-apis/auth/v3/tenant_access_token/internal").length;
      return jsonResponse({ code: 0, tenant_access_token: "t-" + count, expire: 7200 });
    }
    if (path === "/callback/ws/endpoint") {
      if (body?.AppID !== "cli_1" || body?.AppSecret !== SECRET) return jsonResponse({ code: 10003, msg: "bad credentials" });
      return jsonResponse({ code: 0, data: { URL: "wss://ws.test/connect?device_id=d1&service_id=321", ClientConfig: { PingInterval: 1, ReconnectCount: 3 } } });
    }
    if (path === "/open-apis/bot/v3/info") return jsonResponse({ code: 0, bot: { open_id: "bot1", app_name: "小助手" } });
    if (path === "/open-apis/im/v1/files") return jsonResponse({ code: 0, data: { file_key: "uploaded_file_1" } });
    if (path === "/open-apis/im/v1/images") return jsonResponse({ code: 0, data: { image_key: "uploaded_image_1" } });
    if (path === "/open-apis/im/v1/messages/om_quoted") {
      return jsonResponse({ code: 0, data: { items: [{ message_id: "om_quoted", msg_type: "text", sender: { id: "bot1", sender_type: "app" }, body: { content: JSON.stringify({ text: "机器人上一条" }) } }] } });
    }
    if (path === "/open-apis/im/v1/messages/om_other") {
      return jsonResponse({ code: 0, data: { items: [{ message_id: "om_other", msg_type: "text", sender: { id: "ou_2", sender_type: "user" }, body: { content: JSON.stringify({ text: "别人的话" }) } }] } });
    }
    if (path === "/open-apis/im/v1/messages?receive_id_type=chat_id") {
      if (sendResponses.length) return jsonResponse(sendResponses.shift());
      return jsonResponse({ code: 0, data: { message_id: "om_sent_" + calls.length } });
    }
    if (parsed.pathname.startsWith("/open-apis/im/v1/messages/") && parsed.pathname.includes("/resources/")) {
      if (!String(init.headers?.Authorization ?? init.headers?.authorization ?? "").startsWith("Bearer t-")) return jsonResponse({ code: 99991663, msg: "token invalid" }, 401);
      if (parsed.pathname.includes("/resources/file_audio")) {
        const bytes = new TextEncoder().encode("fake-audio-bytes");
        return bytesResponse(bytes, 200, { "content-length": String(bytes.length) });
      }
      return bytesResponse(PNG_1X1, 200, { "content-length": String(PNG_1X1.length) });
    }
    return jsonResponse({ code: 404, msg: "not found" }, 404);
  };
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const revokes: Array<{ messageId: string; conversationId: string | undefined }> = [];
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (state: string, detail = "", identity = "") => { reports.push({ state, detail, identity }); },
    revoke: async (messageId: string, conversationId?: string) => { revokes.push({ messageId, conversationId }); return true; },
  };
  const client = new FeishuClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal,
    fetch: fetchImpl, timers: clock.timers, now: () => 1_700_000_000_000,
    makeSocket: (url: string) => { const socket = new FakeSocket(); socket.url = url; sockets.push(socket); return socket; },
    sleep: async (_ms: number, signal: AbortSignal) => {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  });
  return { client, settings, sockets, calls, delivered, reports, revokes, clock };
}

function eventFrame(payload: unknown, options: { seqId?: number; logId?: number; headers?: Record<string, string>; payloadBytes?: Uint8Array } = {}): Uint8Array {
  const headers = { type: "event", message_id: "evt-1", sum: "1", seq: "0", trace_id: "trace-1", ...(options.headers ?? {}) };
  return encodeFrame({
    seqId: options.seqId ?? 5, logId: options.logId ?? 6, service: 321, method: 1,
    headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
    payload: options.payloadBytes ?? encoder.encode(JSON.stringify(payload)),
  });
}

function sqlEvent(overrides: { message?: any; sender?: any; eventType?: string } = {}) {
  return {
    schema: "2.0",
    header: { event_id: "e1", event_type: overrides.eventType ?? "im.message.receive_v1", token: "tok", app_id: "cli_1" },
    event: {
      sender: { sender_id: { open_id: "ou_1", user_id: "u1" }, sender_type: "user", ...(overrides.sender ?? {}) },
      message: {
        message_id: "om_1", chat_id: "oc_1", chat_type: "group", message_type: "text",
        content: JSON.stringify({ text: "@_user_1 看" }),
        mentions: [{ key: "@_user_1", id: { open_id: "bot1" }, name: "小助手" }],
        create_time: "1700000000000",
        ...(overrides.message ?? {}),
      },
    },
  };
}

test("FeishuClient 长连接：显式连接地址、Bot 身份、Hello 后定时 Ping、事件 ACK 与懒加载图片", async () => {
  const h = feishuHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  assert.equal(socket.url, "wss://ws.test/connect?device_id=d1&service_id=321");
  const endpointCall = h.calls.find((call) => call.path === "/callback/ws/endpoint");
  assert.ok(endpointCall);
  assert.deepEqual(endpointCall!.body, { AppID: "cli_1", AppSecret: SECRET });
  socket.open();
  await flush();
  assert.ok(h.reports.some((report) => report.state === "online" && report.identity === "小助手 · bot1"));
  // 定时 ping（ClientConfig.PingInterval=1 秒）
  assert.equal(socket.sent.length, 0);
  await h.clock.advance(1000);
  assert.equal(socket.sent.length, 1);
  const ping = decodeFrame(socket.sent[0] as Uint8Array);
  assert.equal(ping.method, 0);
  assert.equal(ping.service, 321);
  assert.equal(headerValue(ping, "type"), "ping");

  socket.serverBinary(eventFrame(sqlEvent()));
  await waitFor(() => h.delivered.length === 1);
  const event = h.delivered[0].event;
  assert.equal(event.kind, "group");
  assert.equal(event.conversationId, "oc_1");
  assert.equal(event.senderId, "ou_1");
  assert.equal(event.messageId, "om_1");
  assert.equal(event.mentioned, true);
  assert.equal(event.atMentioned, true);
  assert.equal(event.text, "看");
  assert.equal(event.hasMedia, false);
  assert.equal(event.timestamp, 1_700_000_000_000);
  // ACK 帧保留 message_id 并带 biz_rt 与 code 200
  const ackBytes = socket.sent.find((item) => item instanceof Uint8Array && decodeFrame(item).method === 1);
  assert.ok(ackBytes);
  const ack = decodeFrame(ackBytes as Uint8Array);
  assert.equal(headerValue(ack, "message_id"), "evt-1");
  assert.equal(typeof headerValue(ack, "biz_rt"), "string");
  assert.equal(decoder.decode(ack.payload), JSON.stringify({ code: 200 }));

  // 图片消息：放行后才下载资源
  const imageEvent = sqlEvent({
    message: { message_id: "om_2", message_type: "image", content: JSON.stringify({ image_key: "img_9" }), mentions: [] },
  });
  socket.serverBinary(eventFrame(imageEvent, { seqId: 6, logId: 7, headers: { message_id: "evt-2" } }));
  await waitFor(() => h.delivered.length === 2);
  const imageEventData = h.delivered[1].event;
  assert.equal(imageEventData.text, "");
  assert.equal(imageEventData.hasMedia, true);
  assert.equal(h.calls.some((call) => call.path.includes("/resources/")), false, "未调用 collectAttachments 前不下载");
  const attachments = await h.delivered[1].options.collectAttachments({ image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 0, maxAttachments: 32 });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.deepEqual(attachments[0].data, PNG_1X1);
  const resourceCall = h.calls.find((call) => call.path.includes("/resources/img_9?type=image"));
  assert.ok(resourceCall);
  assert.match(resourceCall!.auth, /^Bearer t-/);
  // 同一次运行内 tenant token 缓存：只取一次 token（初始一次）
  assert.equal(h.calls.filter((call) => call.path === "/open-apis/auth/v3/tenant_access_token/internal").length, 1);
  h.client.stop();
});

test("FeishuClient 长连接：单聊文本、非用户发送者忽略、合包事件只 ACK 一次", async () => {
  const h = feishuHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  socket.open();
  await flush();
  socket.serverBinary(eventFrame(sqlEvent({
    message: { message_id: "om_direct", chat_id: "oc_p2p", chat_type: "p2p", content: JSON.stringify({ text: "私信你好" }), mentions: [] },
  })));
  await waitFor(() => h.delivered.length === 1);
  assert.equal(h.delivered[0].event.kind, "direct");
  assert.equal(h.delivered[0].event.mentioned, false);
  assert.equal(h.delivered[0].event.text, "私信你好");
  // 机器人/应用发送者忽略
  socket.serverBinary(eventFrame(sqlEvent({ sender: { sender_type: "app" }, message: { message_id: "om_app" } })));
  // 非消息事件忽略
  socket.serverBinary(eventFrame(sqlEvent({ eventType: "im.chat.member.bot.added_v1" })));
  await flush();
  assert.equal(h.delivered.length, 1);
  // 合包：sum=2，先 seq=1 再 seq=0；完整前不应 ACK
  const before = socket.sent.length;
  const payloadBytes = encoder.encode(JSON.stringify(sqlEvent({
    message: { message_id: "om_split", chat_id: "oc_split", content: JSON.stringify({ text: "合包消息" }), mentions: [] },
  })));
  const mid = Math.floor(payloadBytes.length / 2);
  socket.serverBinary(eventFrame(null, { seqId: 8, logId: 9, headers: { message_id: "evt-split", sum: "2", seq: "1" }, payloadBytes: payloadBytes.slice(mid) }));
  await flush();
  assert.equal(socket.sent.length, before, "合包未齐不 ACK");
  socket.serverBinary(eventFrame(null, { seqId: 9, logId: 10, headers: { message_id: "evt-split", sum: "2", seq: "0" }, payloadBytes: payloadBytes.slice(0, mid) }));
  await waitFor(() => h.delivered.length === 2);
  assert.equal(h.delivered[1].event.text, "合包消息");
  await flush();
  const acks = socket.sent.slice(before).filter((item): item is Uint8Array => item instanceof Uint8Array).map((bytes) => decodeFrame(bytes));
  assert.equal(acks.length, 1);
  assert.equal(headerValue(acks[0], "message_id"), "evt-split");
  assert.equal(decoder.decode(acks[0].payload), JSON.stringify({ code: 200 }));
  h.client.stop();
});

test("FeishuClient 出站：3000 切分、chat_id 发送、Bearer token；非法 peer 拒绝", async () => {
  const h = feishuHarness();
  const signal = new AbortController().signal;
  await h.client.send({ channel: "hub-feishu", account: "cli_1", peer: "group:oc_1:ou_1", sessionId: "s", text: "字".repeat(7000), deliveryId: "d" } as any, { signal });
  const sends = h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(sends.length, 3);
  for (const send of sends) {
    assert.match(send.auth, /^Bearer t-/);
    assert.equal(send.body.receive_id, "oc_1");
    assert.equal(send.body.msg_type, "text");
  }
  assert.equal(JSON.parse(sends[0].body.content).text.length, 3000);
  assert.equal(JSON.parse(sends[1].body.content).text.length, 3000);
  assert.equal(JSON.parse(sends[2].body.content).text.length, 1000);
  await assert.rejects(() => h.client.send({ channel: "hub-feishu", account: "cli_1", peer: "bad-peer", text: "x" } as any, { signal }), /peer 格式无效/);
});

test("飞书 token 失效时自动刷新并重试一次发送；获取 token 失败不泄露 App Secret", async () => {
  const h = feishuHarness({}, { sendResponses: [{ code: 99991663, msg: "token invalid" }, { code: 0, data: { message_id: "om_ok" } }] });
  await h.client.send({ channel: "hub-feishu", account: "cli_1", peer: "direct:oc_1", text: "hi", deliveryId: "d" } as any, { signal: new AbortController().signal });
  assert.equal(h.calls.filter((call) => call.path === "/open-apis/auth/v3/tenant_access_token/internal").length, 2);
  assert.equal(h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id").length, 2);

  const failing = feishuHarness({}, { failToken: true });
  await failing.client.start();
  await waitFor(() => failing.reports.some((report) => report.state === "error"));
  const report = failing.reports.find((item) => item.state === "error")!;
  assert.match(report.detail, /tenant_access_token 失败：invalid app_secret/);
  assert.equal(report.detail.includes(SECRET), false);
  failing.client.stop();

  const disabled = feishuHarness({ enabled: false });
  await disabled.client.start();
  assert.equal(disabled.reports.at(-1)?.state, "disabled");
  disabled.client.stop();
});

test("testFeishu 鉴权成功/失败并隐藏密钥；缺配置给出明确原因", async () => {
  const h = feishuHarness();
  const ok = await testFeishu(h.settings, async (url: string) => {
    if (url.endsWith("/tenant_access_token/internal")) return jsonResponse({ code: 0, tenant_access_token: "t", expire: 7200 });
    return jsonResponse({ code: 0, bot: { app_name: "小助手" } });
  });
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /小助手/);
  const bad = await testFeishu(h.settings, async (url: string) => {
    if (url.endsWith("/tenant_access_token/internal")) return jsonResponse({ code: 10003, msg: "invalid app_secret" });
    return jsonResponse({ code: 0 });
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  const missing = await testFeishu(sanitize({}));
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /缺少 App ID/);
});

test("飞书群触发增强：parent_id 引用 Bot 视作 @、开头称呼机器人名、quote/replyTo 与撤回事件", async () => {
  const h = feishuHarness();
  h.client.botOpenId = "bot1";
  h.client.botName = "小助手";
  await h.client.handleEvent(sqlEvent({ message: { message_id: "om_reply", parent_id: "om_quoted", content: JSON.stringify({ text: "继续" }), mentions: [] } }));
  const reply = h.delivered[0].event;
  assert.equal(reply.mentioned, true, "引用 Bot 消息视作 @");
  assert.equal(reply.atMentioned, false, "引用 Bot 消息不算明确 @，不固定引用");
  assert.equal(reply.replyTo, "om_quoted");
  assert.equal(reply.quote.messageId, "om_quoted");
  assert.equal(reply.quote.senderId, "bot1");
  assert.equal(reply.quote.text, "机器人上一条");
  assert.equal(reply.text, "继续");
  // 引用普通用户：不置 mentioned，但保留引用
  await h.client.handleEvent(sqlEvent({ message: { message_id: "om_r2", parent_id: "om_other", content: JSON.stringify({ text: "嗯" }), mentions: [] } }));
  const other = h.delivered[1].event;
  assert.equal(other.mentioned, false);
  assert.equal(other.replyTo, "om_other");
  assert.equal(other.quote.text, "别人的话");
  // 拉不到被引用消息时仍保留 replyTo，不阻塞入站
  await h.client.handleEvent(sqlEvent({ message: { message_id: "om_r3", parent_id: "om_missing_q", content: JSON.stringify({ text: "在吗" }), mentions: [] } }));
  const missing = h.delivered[2].event;
  assert.equal(missing.mentioned, false);
  assert.equal(missing.replyTo, "om_missing_q");
  assert.deepEqual(missing.quote, { messageId: "om_missing_q" });
  // 开头称呼机器人名
  await h.client.handleEvent(sqlEvent({ message: { message_id: "om_name", content: JSON.stringify({ text: "小助手 你好" }), mentions: [] } }));
  assert.equal(h.delivered[3].event.mentioned, true);
  assert.equal(h.delivered[3].event.atMentioned, false, "开头称呼机器人名不算明确 @");
  await h.client.handleEvent(sqlEvent({ message: { message_id: "om_name2", content: JSON.stringify({ text: "小助手2 你好" }), mentions: [] } }));
  assert.equal(h.delivered[4].event.mentioned, false);
  // 撤回事件：清理父插件票据/历史
  await h.client.handleEvent({ schema: "2.0", header: { event_type: "im.message.recalled_v1" }, event: { message_id: "om_1", chat_id: "oc_1" } });
  assert.deepEqual(h.revokes.at(-1), { messageId: "om_1", conversationId: "oc_1" });
});

test("飞书附件归一化：音频/文件/视频交给父插件，视频在 limits.video 内下载资源；音频资源按 file 类型取块", async () => {
  const h = feishuHarness();
  const audioEvent = sqlEvent({ message: { message_id: "om_audio", message_type: "audio", content: JSON.stringify({ file_key: "file_audio", file_name: "voice.opus" }), mentions: [] } });
  await h.client.handleEvent(audioEvent);
  const fileEvent = sqlEvent({ message: { message_id: "om_file", message_type: "file", content: JSON.stringify({ file_key: "fk1", file_name: "note.txt" }), mentions: [] } });
  await h.client.handleEvent(fileEvent);
  const videoEvent = sqlEvent({ message: { message_id: "om_video", message_type: "media", content: JSON.stringify({ file_key: "vk1", file_name: "clip.mp4" }), mentions: [] } });
  await h.client.handleEvent(videoEvent);
  assert.equal(h.delivered.length, 3);
  for (const item of h.delivered) {
    assert.equal(item.event.text, "", "占位/转写由父插件统一生成");
    assert.equal(item.event.hasMedia, true);
  }
  const limits = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };
  const audio = await h.delivered[0].options.collectAttachments(limits);
  assert.equal(audio[0].kind, "audio");
  assert.equal(audio[0].filename, "voice.opus");
  assert.equal(new TextDecoder().decode(audio[0].data), "fake-audio-bytes");
  const resourceCall = h.calls.find((call) => call.path.includes("/resources/file_audio?type=file"));
  assert.ok(resourceCall, "音频资源按 type=file 下载");
  const file = await h.delivered[1].options.collectAttachments(limits);
  assert.equal(file[0].kind, "file");
  assert.equal(file[0].filename, "note.txt");
  assert.ok(file[0].data instanceof Uint8Array);
  const video = await h.delivered[2].options.collectAttachments(limits);
  assert.equal(video[0].kind, "video");
  assert.equal(video[0].filename, "clip.mp4");
  assert.ok(video[0].data instanceof Uint8Array, "视频在 limits.video 内下载字节");
  assert.equal(h.calls.some((call) => call.path.includes("vk1?type=file")), true, "视频资源按 type=file 下载");
});

test("FeishuClient 出站 TTS：上传音频文件并以文件消息发送，文本照常发送", async () => {
  const h = feishuHarness();
  const signal = new AbortController().signal;
  await h.client.send({ channel: "hub-feishu", account: "cli_1", peer: "direct:oc_1", sessionId: "s", text: "原文本", deliveryId: "d" } as any, { signal }, { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  const upload = h.calls.find((call) => call.path === "/open-apis/im/v1/files");
  assert.ok(upload && upload.form);
  assert.equal(upload!.form!.get("file_type"), "stream");
  assert.equal(upload!.form!.get("file_name"), "reply.wav");
  const uploaded = upload!.form!.get("file") as File;
  assert.ok(uploaded instanceof Blob);
  assert.equal(uploaded.type, "audio/wav");
  assert.match(upload!.auth, /^Bearer t-/);
  let sends = h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.msg_type, "file");
  assert.deepEqual(JSON.parse(sends[0].body.content), { file_key: "uploaded_file_1" });
  // 语音 + 文本
  await h.client.send({ channel: "hub-feishu", account: "cli_1", peer: "group:oc_1:ou_1", sessionId: "s", text: "原文本", deliveryId: "d2" } as any, { signal }, { text: "文字版", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  sends = h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(sends.length, 3);
  assert.equal(sends[1].body.msg_type, "file");
  assert.equal(sends[2].body.msg_type, "text");
  assert.deepEqual(JSON.parse(sends[2].body.content), { text: "文字版" });
});

test("FeishuClient 出站图片计划：先上传图片再发 image 消息，多页与文字版顺序正确", async () => {
  const h = feishuHarness();
  const signal = new AbortController().signal;
  await h.client.send(
    { channel: "hub-feishu", account: "cli_1", peer: "direct:oc_1", sessionId: "s", text: "原长文", deliveryId: "d" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: "iVBORw0KGgo=", filename: "reply-1.png" }, { mime: "image/png", base64: "AAAA" }], imageApplied: true },
  );
  let uploads = h.calls.filter((call) => call.path === "/open-apis/im/v1/images");
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].form!.get("image_type"), "message");
  const firstImage = uploads[0].form!.get("image") as File;
  assert.ok(firstImage instanceof Blob);
  assert.equal(firstImage.type, "image/png");
  assert.equal(firstImage.name, "reply-1.png");
  assert.match(uploads[0].auth, /^Bearer t-/);
  let sends = h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(sends.length, 2);
  assert.equal(sends[0].body.msg_type, "image");
  assert.deepEqual(JSON.parse(sends[0].body.content), { image_key: "uploaded_image_1" });
  assert.equal(sends[0].body.receive_id, "oc_1");
  // 图片 + 文字版：先图片，后文字
  await h.client.send(
    { channel: "hub-feishu", account: "cli_1", peer: "group:oc_1:ou_1", sessionId: "s", text: "长文", deliveryId: "d2" } as any,
    { signal },
    { text: "文字版", images: [{ mime: "image/png", base64: "BBBB" }] },
  );
  uploads = h.calls.filter((call) => call.path === "/open-apis/im/v1/images");
  sends = h.calls.filter((call) => call.path === "/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(uploads.length, 3);
  assert.equal(sends.length, 4);
  assert.equal(sends[2].body.msg_type, "image");
  assert.equal(sends[3].body.msg_type, "text");
  assert.deepEqual(JSON.parse(sends[3].body.content), { text: "文字版" });
});

test("飞书设置页：多账号卡片、密钥不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "fs-main", ...sanitize({ appId: "cli_1", appSecret: SECRET }) },
    { id: "fs-alt", ...sanitize({ appId: "cli_2", appSecret: "FEISHU-ALT-SECRET-888" }) },
  ];
  const saved: any[] = [];
  registerFeishuPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "fs-main", state: "online", detail: "长连接已建立", identity: "小助手 · bot1", permission: "ask", persona: "active", registered: true, counts: { received: 1, dispatched: 1, dropped: 0, failed: 0 }, events: [], lastError: "" },
      { id: "fs-alt", state: "disabled", detail: "账号已停用", identity: "", permission: null, persona: null, registered: false, counts: { received: 0, dispatched: 0, dropped: 0, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "fs-main", detail: id === "fs-main" ? "鉴权成功：小助手（cli_1）" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["飞书", "账号 ID（唯一标识", "App ID", "App Secret", "飞书开放平台地址", "OpenAPI 请求超时", "保存全部账号并应用", "添加账号", "使用长连接接收事件", "fs-main", "fs-alt"]) assert.ok(page.body.includes(label), "页面应包含：" + label);
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes(SECRET), false);
  assert.equal(page.body.includes("FEISHU-ALT-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [{ id: "fs-main", requestTimeoutMs: 8000 }, { id: "fs-alt", appId: "cli_2", appSecret: "" }] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].requestTimeoutMs, 8000);
  assert.equal(accounts[0].appSecret, SECRET);
  assert.equal(accounts[1].appSecret, "FEISHU-ALT-SECRET-888");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "小助手 · bot1");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "fs-main" } });
  assert.equal(test.json.ok, true);
});
