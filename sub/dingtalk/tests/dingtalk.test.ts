/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CALLBACK_TOPIC, DingTalkClient, audioDurationMs, dingTalkUserId, parseDingTalkMessage, safeError, testDingTalk } from "../src/bot.ts";
import { DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerDingTalkPage } from "../src/page.ts";
import { FakeSocket, bytesResponse, callHandler, fakeContext, fakeHub, flush, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "DING-CLIENT-SECRET-777";
const CLIENT_ID = "ding-client-id-1";
const BASE = "https://ding.test";

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

const LIMITS = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };

function makeWav(seconds = 1, sampleRate = 16000): Uint8Array {
  const dataBytes = Math.round(seconds * sampleRate * 2);
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write("WAVE", 8, "ascii");
  bytes.write("fmt ", 12, "ascii");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "ascii");
  bytes.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(bytes);
}

test("钉钉账号配置：旧单账号迁移、accounts 列表、密钥合并与合法 URL 收敛", () => {
  const legacy = parseConfig({ clientId: " " + CLIENT_ID + " ", clientSecret: " " + SECRET + " ", account: " ding-main ", apiBase: BASE + "/", oapiBase: BASE + "/", requestTimeoutMs: 99999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "ding-main");
  assert.equal(legacy.accounts[0].clientId, CLIENT_ID);
  assert.equal(legacy.accounts[0].clientSecret, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].oapiBase, BASE);
  assert.equal(legacy.accounts[0].requestTimeoutMs, 60000);
  assert.equal(parseConfig({ enabled: false }).accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);

  const parsed = parseConfig({ accounts: [
    { id: "d-a", clientId: "1", clientSecret: "sa", apiBase: BASE },
    { id: "d-a", clientId: "2", clientSecret: "dup" },
    { id: "bad id", clientId: "3", clientSecret: "x" },
  ] });
  assert.equal(parsed.accounts.length, 1);
  const merged = mergeAccounts(parsed.accounts, [
    { id: "d-a", requestTimeoutMs: 8000, clientSecret: "" },
    { id: "d-b", clientId: "2", clientSecret: "sb", apiBase: BASE },
  ]);
  assert.equal(merged[0].clientSecret, "sa", "留空保持原密钥");
  assert.equal(merged[0].requestTimeoutMs, 8000);
  assert.equal(merged[1].clientSecret, "sb");
  assert.equal(redactAccounts(merged)[0].clientSecret, "saved");
  assert.throws(() => mergeAccounts([], [{ id: "d-a" }, { id: "d-a" }]), /账号 ID 重复/);
  assert.equal(configured(sanitize({})).ok, false);
  assert.match(configured(sanitize({})).reason ?? "", /缺少 clientId/);
  assert.match(configured(sanitize({ clientId: CLIENT_ID })).reason ?? "", /缺少 clientSecret/);
  assert.equal(configured(merged[1]).ok, true);
  const fallback = sanitize({ apiBase: "ftp://bad", oapiBase: "not a url" });
  assert.equal(fallback.apiBase, DEFAULTS.apiBase);
  assert.equal(fallback.oapiBase, DEFAULTS.oapiBase);
  assert.equal(dingTalkUserId("$:LWCP_v1:$abc123"), "abc123");
  assert.equal(dingTalkUserId("plain"), "plain");
  assert.equal(audioDurationMs(makeWav(1), "audio/wav"), 1000);
  assert.equal(audioDurationMs(new Uint8Array([1, 2, 3]), "audio/wav"), 1000);
  assert.equal(safeError(new Error("secret " + SECRET + " token DING-TOK"), SECRET, "DING-TOK").includes(SECRET), false);
});

test("钉钉回调消息归一化：群聊/单聊、@ 机器人、richText 去重、图片/语音/文件媒体描述", () => {
  const base = {
    conversationId: "cid-group", conversationType: "2", msgId: "m1", senderId: "$:LWCP_v1:$sender-x", senderStaffId: "STAFF1",
    senderNick: "Alice", robotCode: CLIENT_ID, chatbotUserId: "BOTD", isInAtList: true, atUsers: [{ dingtalkId: "BOTD" }],
    msgtype: "text", text: { content: "你好" }, createAt: 1_700_000_000_000,
  };
  const group = parseDingTalkMessage(base)!;
  assert.equal(group.kind, "group");
  assert.equal(group.conversationId, "cid-group");
  assert.equal(group.senderId, "STAFF1");
  assert.equal(group.senderName, "Alice");
  assert.equal(group.mentioned, true);
  assert.equal(group.text, "你好");
  assert.equal(group.hasMedia, false);
  assert.equal(group.timestamp, 1_700_000_000_000);
  const unmentioned = parseDingTalkMessage({ ...base, isInAtList: false, atUsers: [] })!;
  assert.equal(unmentioned.mentioned, false);
  // text 正文带 @机器人 时清理首段
  const textAt = parseDingTalkMessage({ ...base, text: { content: "@机器人 /help" } })!;
  assert.equal(textAt.text, "/help");

  const rich = parseDingTalkMessage({
    ...base, msgId: "m2", msgtype: "richText",
    content: { richText: [{ text: "@机器人" }, { text: "/help" }, { type: "picture", downloadCode: "img-1" }] },
  })!;
  assert.equal(rich.text, "/help");
  assert.equal(rich.hasMedia, true);
  assert.equal(rich.media.length, 1);
  assert.equal(rich.media[0].kind, "image");
  assert.equal(rich.media[0].downloadCode, "img-1");
  // 非首位的 @ 文本保留；没有 @ 机器人时首个 @ 文本也保留
  const richOther = parseDingTalkMessage({
    ...base, atUsers: [{ dingtalkId: "OTHER" }], isInAtList: false, msgtype: "richText",
    content: { richText: [{ text: "@Other" }, { text: "/help" }] },
  })!;
  assert.equal(richOther.text, "@Other/help");
  assert.equal(richOther.mentioned, false);

  const picture = parseDingTalkMessage({ ...base, msgtype: "picture", content: { downloadCode: "pic-1" } })!;
  assert.equal(picture.text, "");
  assert.equal(picture.media[0].kind, "image");
  assert.equal(picture.hasMedia, true);
  const audio = parseDingTalkMessage({ ...base, msgtype: "audio", content: { downloadCode: "aud-1", fileExtension: "amr" } })!;
  assert.equal(audio.media[0].kind, "audio");
  assert.equal(audio.media[0].filename, "voice.amr");
  assert.equal(audio.media[0].mime, "audio/amr");
  const file = parseDingTalkMessage({ ...base, msgtype: "file", content: { downloadCode: "file-1", fileName: "report.pdf", fileExtension: "pdf" } })!;
  assert.equal(file.media[0].kind, "file");
  assert.equal(file.media[0].filename, "report.pdf");
  assert.equal(file.media[0].mime, "application/octet-stream");

  const direct = parseDingTalkMessage({ ...base, conversationType: "1", conversationId: "enc-cid", senderStaffId: "STAFF9", isInAtList: false, atUsers: [] })!;
  assert.equal(direct.kind, "direct");
  assert.equal(direct.conversationId, "STAFF9", "单聊回复目标使用 senderStaffId");
  assert.equal(direct.senderId, "STAFF9");
  assert.equal(direct.mentioned, false);
  assert.equal(parseDingTalkMessage({ ...base, msgId: "" }), null);
  assert.equal(parseDingTalkMessage({ ...base, senderStaffId: "", senderId: "" }), null);
  assert.equal(parseDingTalkMessage({ ...base, msgtype: "unknown" }), null);
});

function dingHarness(overrides: Record<string, any> = {}, options: { failToken?: boolean; failVoiceUpload?: boolean } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), clientId: (overrides.clientId ?? CLIENT_ID), clientSecret: (overrides.clientSecret ?? SECRET), apiBase: BASE, oapiBase: BASE };
  const calls: Array<{ method: string; path: string; url: string; query: Record<string, string>; body: any; headers: Record<string, string>; form?: FormData | null }> = [];
  const sockets: FakeSocket[] = [];
  const socketUrls: string[] = [];
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const controller = new AbortController();
  const state = { tokenCount: 0, uploadCount: 0 };
  const fetchImpl = async (url: string, init: any = {}): Promise<Response> => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => { query[key] = value; });
    if (parsed.hostname === "cdn.test") return bytesResponse(PNG_1X1);
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    let body: any = {};
    if (!isForm && typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = {}; } }
    calls.push({ method: init.method ?? "GET", path, url, query, body, headers: init.headers ?? {}, form: isForm ? init.body : null });
    if (path === "/v1.0/oauth2/accessToken") {
      state.tokenCount += 1;
      if (options.failToken) return jsonResponse({ code: "InvalidAuthentication", message: "bad secret " + SECRET }, 401);
      return jsonResponse({ accessToken: "DING-TOK-" + state.tokenCount, expireIn: 7200 });
    }
    if (path === "/v1.0/gateway/connections/open") {
      if (options.failToken) return jsonResponse({ code: "InvalidAuthentication", message: "bad secret " + SECRET }, 401);
      return jsonResponse({ endpoint: "wss://stream.test/connect", ticket: "TICKET+/=" });
    }
    if (path === "/v1.0/robot/messageFiles/download") {
      return jsonResponse({ downloadUrl: "https://cdn.test/download/file" });
    }
    if (path === "/v1.0/robot/groupMessages/send" || path === "/v1.0/robot/oToMessages/batchSend") {
      return jsonResponse({ processQueryKey: "pqk-1" });
    }
    if (path === "/media/upload") {
      state.uploadCount += 1;
      if (options.failVoiceUpload && query.type === "voice") return jsonResponse({ errcode: 40001, errmsg: "voice upload rejected" });
      return jsonResponse({ errcode: 0, errmsg: "ok", media_id: "MID-" + (query.type || "file") + "-" + state.uploadCount });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  const makeSocket = (url: string) => {
    const socket = new FakeSocket();
    socketUrls.push(url);
    sockets.push(socket);
    return socket;
  };
  const sleep = (_ms: number, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
    if (signal.aborted) { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (stateName: string, detail = "", identity = "") => { reports.push({ state: stateName, detail, identity }); },
    revoke: async () => true,
  };
  const client = new DingTalkClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: controller.signal,
    fetch: fetchImpl, makeSocket, sleep, now: () => 1_700_000_000_000,
  });
  return { client, calls, sockets, socketUrls, delivered, reports, controller, state, settings };
}

test("钉钉 Stream 网关：open 换 endpoint+ticket → 在线 → CALLBACK 先 ACK 再派发、EVENT ACK、媒体下载、disconnect 重连", async () => {
  const h = dingHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  assert.equal(h.socketUrls[0], "wss://stream.test/connect?ticket=TICKET%2B%2F%3D");
  const openCall = h.calls.find((call) => call.path === "/v1.0/gateway/connections/open")!;
  assert.equal(openCall.body.clientId, CLIENT_ID);
  assert.equal(openCall.body.clientSecret, SECRET);
  assert.deepEqual(openCall.body.subscriptions, [{ type: "EVENT", topic: "*" }, { type: "CALLBACK", topic: CALLBACK_TOPIC }]);
  const socket = h.sockets[0];
  socket.open();
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  assert.equal(h.reports.find((report) => report.state === "online")!.identity, CLIENT_ID);

  const groupData = {
    conversationId: "cid-group", conversationType: "2", createAt: 1_700_000_000_000, msgId: "msg-1",
    senderId: "$:LWCP_v1:$sender-x", senderStaffId: "STAFF1", senderNick: "Alice", chatbotUserId: "BOTD", robotCode: CLIENT_ID,
    isInAtList: true, atUsers: [{ dingtalkId: "BOTD" }], msgtype: "text", text: { content: "你好钉钉" },
  };
  socket.server({ specVersion: "1.0", type: "CALLBACK", headers: { messageId: "mid-1", topic: CALLBACK_TOPIC, time: "1700000000000" }, data: JSON.stringify(groupData) });
  await waitFor(() => h.delivered.length === 1);
  const ack = socket.json().find((frame) => frame.headers?.messageId === "mid-1");
  assert.ok(ack, "CALLBACK 必须先回 ACK");
  assert.equal(ack.code, 200);
  assert.equal(ack.headers.contentType, "application/json");
  const group = h.delivered[0].event;
  assert.equal(group.kind, "group");
  assert.equal(group.conversationId, "cid-group");
  assert.equal(group.senderId, "STAFF1");
  assert.equal(group.senderName, "Alice");
  assert.equal(group.messageId, "msg-1");
  assert.equal(group.text, "你好钉钉");
  assert.equal(group.mentioned, true);
  assert.equal(group.atMentioned, true);
  assert.equal(group.hasMedia, false);

  // 图片回调：只在 collect 阶段调用 messageFiles/download 并下载字节
  const pictureData = { ...groupData, msgId: "msg-2", msgtype: "picture", content: { downloadCode: "img-code-1" } };
  socket.server({ type: "CALLBACK", headers: { messageId: "mid-2", topic: CALLBACK_TOPIC }, data: JSON.stringify(pictureData) });
  await waitFor(() => h.delivered.length === 2);
  assert.equal(h.delivered[1].event.hasMedia, true);
  const attachments = await h.delivered[1].options.collectAttachments(LIMITS);
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.deepEqual(attachments[0].data, PNG_1X1);
  const downloadCall = h.calls.find((call) => call.path === "/v1.0/robot/messageFiles/download")!;
  assert.equal(downloadCall.body.downloadCode, "img-code-1");
  assert.equal(downloadCall.body.robotCode, CLIENT_ID);
  assert.equal(downloadCall.headers["x-acs-dingtalk-access-token"], "DING-TOK-1");

  // 单聊回调（senderStaffId 作为会话）
  socket.server({ type: "CALLBACK", headers: { messageId: "mid-3", topic: CALLBACK_TOPIC }, data: JSON.stringify({ ...groupData, msgId: "msg-3", conversationType: "1", conversationId: "enc", senderStaffId: "STAFF9", isInAtList: false, atUsers: [], text: { content: "单聊" } }) });
  await waitFor(() => h.delivered.length === 3);
  assert.equal(h.delivered[2].event.kind, "direct");
  assert.equal(h.delivered[2].event.conversationId, "STAFF9");
  assert.equal(h.delivered[2].event.mentioned, false);
  assert.equal(h.delivered[2].event.atMentioned, false);

  // EVENT 回调也需要 ACK，且不回显机器人密钥
  socket.server({ type: "EVENT", headers: { messageId: "evt-1", topic: "user_add_org" }, data: JSON.stringify({ userId: ["u1"] }) });
  await waitFor(() => socket.json().some((frame) => frame.headers?.messageId === "evt-1"));
  const eventAck = socket.json().find((frame) => frame.headers?.messageId === "evt-1");
  assert.equal(eventAck.code, 200);
  assert.equal(JSON.parse(eventAck.data).userId[0], "u1");

  // SYSTEM disconnect → 回 ACK 并关闭当前 WebSocket；随后进入 reconnecting
  socket.server({ type: "SYSTEM", headers: { messageId: "sys-1", topic: "disconnect" }, data: "{}" });
  await waitFor(() => socket.closedWith === 1000);
  assert.ok(socket.json().some((frame) => frame.headers?.messageId === "sys-1"));
  await waitFor(() => h.reports.some((report) => report.state === "reconnecting"));
  h.client.stop();
  await flush();
});

test("钉钉出站：群聊/单聊 sampleMarkdown 切分、图片 sampleImageMsg、语音 sampleAudio 与语音失败回退文本", async () => {
  const h = dingHarness();
  const signal = new AbortController().signal;
  const text = "字".repeat(3600);
  await h.client.send({ channel: "hub-dingtalk", account: "acc", peer: "group:cid-group:STAFF1", sessionId: "s", text, deliveryId: "d", replyTo: "m1" } as any, { signal });
  let groupSends = h.calls.filter((call) => call.path === "/v1.0/robot/groupMessages/send");
  assert.equal(groupSends.length, 2);
  assert.equal(groupSends[0].body.openConversationId, "cid-group");
  assert.equal(groupSends[0].body.robotCode, CLIENT_ID);
  assert.equal(groupSends[0].body.msgKey, "sampleMarkdown");
  assert.equal(groupSends[0].headers["x-acs-dingtalk-access-token"], "DING-TOK-1");
  const firstParam = JSON.parse(groupSends[0].body.msgParam);
  assert.equal(firstParam.title, "WhaleLife");
  assert.equal(firstParam.text.length, 3500);
  assert.equal(JSON.parse(groupSends[1].body.msgParam).text.length, 100);
  assert.equal(typeof groupSends[0].body.msgParam, "string", "msgParam 必须是 JSON 字符串");

  await h.client.send({ channel: "hub-dingtalk", account: "acc", peer: "direct:STAFF9", sessionId: "s", text: "单聊回复", deliveryId: "d2" } as any, { signal });
  const directSend = h.calls.filter((call) => call.path === "/v1.0/robot/oToMessages/batchSend").at(-1)!;
  assert.deepEqual(directSend.body.userIds, ["STAFF9"]);
  assert.equal(directSend.body.robotCode, CLIENT_ID);
  assert.equal(JSON.parse(directSend.body.msgParam).text, "单聊回复");

  // 图片：上传 image 媒体 → sampleImageMsg photoURL=mediaId
  const png = Buffer.from(PNG_1X1).toString("base64");
  await h.client.send(
    { channel: "hub-dingtalk", account: "acc", peer: "group:cid-group", sessionId: "s", text: "", deliveryId: "d3" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: png, filename: "reply-1.png" }], imageApplied: true },
  );
  const upload = h.calls.filter((call) => call.path === "/media/upload" && call.query.type === "image").at(-1)!;
  assert.ok(upload.form);
  assert.equal(upload.query.access_token, "DING-TOK-1");
  const file = upload.form!.get("media") as File;
  assert.ok(file instanceof Blob);
  assert.equal(file.name, "reply-1.png");
  assert.equal(file.type, "image/png");
  groupSends = h.calls.filter((call) => call.path === "/v1.0/robot/groupMessages/send");
  const imageSend = groupSends.at(-1)!;
  assert.equal(imageSend.body.msgKey, "sampleImageMsg");
  assert.equal(JSON.parse(imageSend.body.msgParam).photoURL.startsWith("MID-image-"), true);

  // 语音：上传 voice 媒体（reply.wav）→ sampleAudio，duration 按 WAV 头估算为 1000ms
  const wav = makeWav(1);
  await h.client.send(
    { channel: "hub-dingtalk", account: "acc", peer: "direct:STAFF9", sessionId: "s", text: "备用文本", deliveryId: "d4" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: Buffer.from(wav).toString("base64") }, ttsApplied: true },
  );
  const voiceUpload = h.calls.filter((call) => call.path === "/media/upload" && call.query.type === "voice").at(-1)!;
  assert.equal((voiceUpload.form!.get("media") as File).name, "reply.wav");
  const directSends = h.calls.filter((call) => call.path === "/v1.0/robot/oToMessages/batchSend");
  const voiceSend = directSends.at(-1)!;
  assert.equal(voiceSend.body.msgKey, "sampleAudio");
  const audioParam = JSON.parse(voiceSend.body.msgParam);
  assert.equal(audioParam.duration, "1000");
  assert.match(audioParam.mediaId, /^MID-voice-/);
  assert.equal(directSends.length, 2, "voice_only 成功时只发语音，不再发文字");

  // 语音上传失败：自动回退为原文本 sampleMarkdown
  const failed = dingHarness({}, { failVoiceUpload: true });
  await failed.client.send(
    { channel: "hub-dingtalk", account: "acc", peer: "group:cid-group", sessionId: "s", text: "回退文本", deliveryId: "d5" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: Buffer.from(wav).toString("base64") }, ttsApplied: true },
  );
  const fallback = failed.calls.filter((call) => call.path === "/v1.0/robot/groupMessages/send").at(-1)!;
  assert.equal(fallback.body.msgKey, "sampleMarkdown");
  assert.equal(JSON.parse(fallback.body.msgParam).text, "回退文本");
  await assert.rejects(() => h.client.send({ channel: "hub-dingtalk", account: "acc", peer: "bad-peer", text: "x" } as any, { signal }), /peer 格式无效/);
  h.client.stop();
  failed.client.stop();
});

test("钉钉未配置/停用/凭据失败上报状态且不泄露密钥，testDingTalk 验证凭据", async () => {
  const controller = new AbortController();
  const reports: Array<{ state: string; detail: string }> = [];
  const child: any = { deliver: async () => ({ action: "dispatch" }), report: async (state: string, detail = "") => { reports.push({ state, detail }); }, revoke: async () => true };
  const logger = { info() {}, warn() {}, error() {} };
  const disabled = new DingTalkClient({ settings: sanitize({ enabled: false, clientId: CLIENT_ID, clientSecret: SECRET }), child, logger, signal: controller.signal });
  await disabled.start();
  assert.equal(reports.at(-1)?.state, "disabled");
  disabled.stop();
  const missing = new DingTalkClient({ settings: sanitize({ enabled: true, clientId: "", clientSecret: "" }), child, logger, signal: controller.signal });
  await missing.start();
  assert.equal(reports.at(-1)?.state, "error");
  assert.match(reports.at(-1)?.detail ?? "", /缺少 clientId/);
  missing.stop();

  const failing = dingHarness({}, { failToken: true });
  await failing.client.start();
  await waitFor(() => failing.reports.some((report) => report.state === "error"));
  const errorReport = failing.reports.find((report) => report.state === "error")!;
  assert.match(errorReport.detail, /打开钉钉 Stream 连接失败/);
  assert.equal(errorReport.detail.includes(SECRET), false, "错误信息不能泄露 clientSecret");
  await waitFor(() => failing.reports.some((report) => report.state === "reconnecting"));
  await assert.rejects(
    () => failing.client.send({ channel: "hub-dingtalk", account: "acc", peer: "direct:STAFF1", text: "x" } as any, { signal: new AbortController().signal }),
    (error: any) => /获取钉钉 accessToken 失败/.test(error.message) && !error.message.includes(SECRET),
  );
  failing.client.stop();

  const ok = await testDingTalk({ ...DEFAULTS, clientId: CLIENT_ID, clientSecret: SECRET, apiBase: BASE }, (async () => jsonResponse({ accessToken: "TOK", expireIn: 7200 })) as any);
  assert.equal(ok.ok, true);
  assert.match(ok.detail, new RegExp(CLIENT_ID));
  const bad = await testDingTalk({ ...DEFAULTS, clientId: CLIENT_ID, clientSecret: SECRET, apiBase: BASE }, (async () => jsonResponse({ code: "InvalidAuthentication", message: "bad " + SECRET }, 401)) as any);
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  const missingConfig = await testDingTalk(sanitize({}));
  assert.equal(missingConfig.ok, false);
  assert.match(missingConfig.detail, /缺少 clientId/);
});

test("钉钉设置页：多账号卡片、ClientSecret 不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "ding-main", ...sanitize({ clientId: "ding-1", clientSecret: "DING-PAGE-SECRET-999" }) },
    { id: "ding-alt", ...sanitize({ clientId: "ding-2", clientSecret: "DING-PAGE-SECRET-888" }) },
  ];
  const saved: any[] = [];
  registerDingTalkPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "ding-main", state: "online", detail: "Stream 已连接", identity: "ding-1", permission: "full", persona: "active", registered: true, counts: { received: 1, dispatched: 1, dropped: 0, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "ding-main", detail: id === "ding-main" ? "连接成功" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["钉钉", "账号 ID（唯一标识", "ClientID", "ClientSecret", "钉钉 OpenAPI 地址", "媒体上传地址", "保存全部账号并应用", "钉钉开放平台准备", "Stream 模式", "ding-main", "ding-alt"]) {
    assert.ok(page.body.includes(label), "页面应包含：" + label);
  }
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes("DING-PAGE-SECRET-999"), false);
  assert.equal(page.body.includes("DING-PAGE-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [
      { id: "ding-main", requestTimeoutMs: 9000 },
      { id: "ding-alt", clientId: "ding-2", requestTimeoutMs: 5000, clientSecret: "NEW-DING-PAGE-SECRET" },
    ] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].requestTimeoutMs, 9000);
  assert.equal(accounts[0].clientSecret, "DING-PAGE-SECRET-999", "密钥未提交时保留原值");
  assert.equal(accounts[1].clientSecret, "NEW-DING-PAGE-SECRET");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "ding-1");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "ding-main" } });
  assert.equal(test.json.ok, true);
  const channel = await callHandler(env.apis.find((api) => api.path.endsWith("api/channel-enabled"))!.handler, { body: { enabled: false } });
  assert.equal(channel.json.ok, true);
});
