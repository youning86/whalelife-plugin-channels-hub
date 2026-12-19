/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { QQOfficialClient, extractQQOfficialText, qqOfficialMedia, safeError, testQQOfficial } from "../src/bot.ts";
import { DEFAULTS, SANDBOX_API_BASE, apiBaseFor, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerQQOfficialPage } from "../src/page.ts";
import { FakeSocket, bytesResponse, callHandler, fakeContext, fakeHub, flush, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "QQ-APP-SECRET-999";
const APP_ID = "102000888";
const BASE = "https://qq.test";
const TOKEN_URL = BASE + "/app/getAppAccessToken";
const WS_URL = "wss://qq-gateway.test/websocket";

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

const LIMITS = { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 };

test("QQ 官方机器人账号配置：旧单账号迁移、accounts 列表、密钥合并与沙箱地址", () => {
  const legacy = parseConfig({ appId: " " + APP_ID + " ", appSecret: " " + SECRET + " ", sandbox: true, account: " qq-main ", apiBase: BASE + "/", requestTimeoutMs: 999 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "qq-main");
  assert.equal(legacy.accounts[0].appId, APP_ID);
  assert.equal(legacy.accounts[0].appSecret, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].requestTimeoutMs, 2000);
  assert.equal(legacy.accounts[0].sandbox, true);
  const legacyDefault = parseConfig({ appId: APP_ID, appSecret: SECRET });
  assert.equal(legacyDefault.accounts.length, 1);
  assert.equal(legacyDefault.accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);

  const parsed = parseConfig({ accounts: [
    { id: "qq-a", appId: "1", appSecret: "sa", apiBase: BASE },
    { id: "qq-a", appId: "2", appSecret: "dup" },
    { id: "bad id", appId: "3", appSecret: "x" },
  ] });
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.accounts[0].id, "qq-a");
  const merged = mergeAccounts(parsed.accounts, [
    { id: "qq-a", requestTimeoutMs: 8000, appSecret: "" },
    { id: "qq-b", appId: "2", appSecret: "sb", apiBase: BASE },
  ]);
  assert.equal(merged[0].appSecret, "sa", "留空保持原密钥");
  assert.equal(merged[0].requestTimeoutMs, 8000);
  assert.equal(merged[1].appSecret, "sb");
  assert.equal(redactAccounts(merged)[0].appSecret, "saved");
  assert.throws(() => mergeAccounts([], [{ id: "qq-a" }, { id: "qq-a" }]), /账号 ID 重复/);
  assert.equal(configured(sanitize({ appId: APP_ID, appSecret: "bad secret" })).ok, false);
  assert.match(configured(sanitize({})).reason ?? "", /缺少 appId/);
  assert.match(configured(sanitize({ appId: APP_ID })).reason ?? "", /缺少 appSecret/);
  assert.equal(configured(merged[1]).ok, true);
  const fallback = sanitize({ apiBase: "ftp://bad", tokenUrl: "not a url" });
  assert.equal(fallback.apiBase, DEFAULTS.apiBase);
  assert.equal(fallback.tokenUrl, DEFAULTS.tokenUrl);
  assert.equal(sanitize({ sandbox: true }).sandbox, true);
  assert.equal(apiBaseFor({ apiBase: DEFAULTS.apiBase, sandbox: true }), SANDBOX_API_BASE);
  assert.equal(apiBaseFor({ apiBase: BASE, sandbox: true }), BASE, "自定义 apiBase 不受 sandbox 影响");
});

test("QQ 官方机器人文本/媒体归一化：清理自身 @ 标记、表情标签、附件分类与密钥脱敏", () => {
  let parsed = extractQQOfficialText("<@!BOT1> 你好", "BOT1", [{ id: "BOT1", is_you: true }]);
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "你好");
  parsed = extractQQOfficialText('<qqbot-at-user id="BOT1" /> hello there', "BOT1", []);
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "hello there");
  parsed = extractQQOfficialText("before<@other>after", "BOT1", []);
  assert.equal(parsed.mentioned, false);
  assert.equal(parsed.text, "before<@other>after", "别人的 @ 标记保留");
  parsed = extractQQOfficialText("hi <faceType=4,faceId=\"\",ext=\"eyJ0ZXh0Ijoi5ruh5aS06Zeu5Y+3In0=\">", "BOT1", []);
  assert.equal(parsed.text, "hi [表情:满头问号]");
  const media = qqOfficialMedia([
    { content_type: "image/png", filename: "a.png", url: "cdn.test/a.png", size: 12 },
    { content_type: "voice", filename: "v.silk", url: "https://cdn.test/v.silk" },
    { content_type: "video/mp4", filename: "clip.mp4", url: "https://cdn.test/clip.mp4", size: 99 },
    { filename: "report.pdf", url: "https://cdn.test/report.pdf" },
    { url: "" },
  ]);
  assert.equal(media.length, 4);
  assert.equal(media[0].kind, "image");
  assert.equal(media[0].url, "https://cdn.test/a.png");
  assert.equal(media[1].kind, "audio");
  assert.equal(media[2].kind, "video");
  assert.equal(media[3].kind, "file");
  assert.equal(safeError(new Error("token " + SECRET + " and TOK-X failed"), SECRET, "TOK-X").includes(SECRET), false);
  assert.equal(safeError(new Error("token " + SECRET + " and TOK-X failed"), SECRET, "TOK-X").includes("TOK-X"), false);
});

function qqHarness(overrides: Record<string, any> = {}, options: { failToken?: boolean; failPassiveOnce?: boolean; failFileType?: number } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), appId: (overrides.appId ?? APP_ID), appSecret: (overrides.appSecret ?? SECRET), apiBase: BASE, tokenUrl: TOKEN_URL };
  const calls: Array<{ method: string; path: string; url: string; body: any; headers: Record<string, string>; form?: FormData | null }> = [];
  const sockets: FakeSocket[] = [];
  const socketUrls: string[] = [];
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const controller = new AbortController();
  const state = { tokenCount: 0, failedPassive: false, tokenRetry401: Boolean((options as any).tokenRetry401) };
  const fetchImpl = async (url: string, init: any = {}): Promise<Response> => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (url === TOKEN_URL) {
      state.tokenCount += 1;
      if (options.failToken) return jsonResponse({ message: "bad secret " + SECRET }, 401);
      return jsonResponse({ access_token: "TOK-" + state.tokenCount, expires_in: 7200 });
    }
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const body = !isForm && typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (path === "/cdn/attachments/img.png" || parsed.hostname === "cdn.test") return bytesResponse(PNG_1X1);
    calls.push({ method: init.method ?? "GET", path, url, body, headers: init.headers ?? {}, form: isForm ? init.body : null });
    if (path === "/users/@me") return jsonResponse({ id: "BOT1", username: "mybot" });
    if (path === "/gateway/bot") return jsonResponse({ url: WS_URL });
    if (path.endsWith("/files")) {
      if (options.failFileType !== undefined && body.file_type === options.failFileType) return jsonResponse({ message: "upload rejected" }, 400);
      return jsonResponse({ file_uuid: "fu-1", file_info: "fi-1", ttl: 3600 });
    }
    if (path.endsWith("/messages")) {
      if (options.failPassiveOnce && body.msg_id && !state.failedPassive) {
        state.failedPassive = true;
        return jsonResponse({ message: "passive reply expired" }, 400);
      }
      return jsonResponse({ id: "sent-" + calls.length, timestamp: "1700000000" });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  const makeSocket = (url: string) => {
    const socket = new FakeSocket();
    socketUrls.push(url);
    sockets.push(socket);
    return socket;
  };
  const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
    if (signal.aborted) { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (stateName: string, detail = "", identity = "") => { reports.push({ state: stateName, detail, identity }); },
    revoke: async () => true,
  };
  const client = new QQOfficialClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: controller.signal,
    fetch: fetchImpl, makeSocket, sleep, now: () => 1_700_000_000_000, random: () => 0.123,
  });
  return { client, calls, sockets, socketUrls, delivered, reports, controller, state, settings };
}

test("QQ 官方 Gateway：获取 token → /gateway/bot → Hello → Identify → READY 上线 → 群/单聊/频道/频道私信事件归一化", async () => {
  const h = qqHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  assert.equal(h.socketUrls[0], WS_URL);
  assert.equal(h.calls.some((call) => call.path === "/gateway/bot" && call.headers.Authorization === "QQBot TOK-1" && call.headers["X-Union-Appid"] === APP_ID), true);
  const socket = h.sockets[0];
  socket.open();
  socket.server({ op: 10, d: { heartbeat_interval: 30000 } });
  await waitFor(() => socket.json().some((frame) => frame.op === 2));
  const identify = socket.json().find((frame) => frame.op === 2);
  assert.equal(identify.d.token, "QQBot TOK-1");
  assert.equal(identify.d.shard[0], 0);
  assert.equal(identify.d.shard[1], 1);
  assert.ok((identify.d.intents & (1 << 25)) !== 0 && (identify.d.intents & (1 << 30)) !== 0 && (identify.d.intents & (1 << 12)) !== 0);
  socket.server({ op: 0, s: 1, t: "READY", d: { session_id: "SESS-1", user: { id: "BOT1", username: "mybot" } } });
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  assert.match(h.reports.find((report) => report.state === "online")!.identity, /mybot · BOT1/);

  socket.server({ op: 0, s: 2, t: "GROUP_AT_MESSAGE_CREATE", d: {
    id: "gm1", group_openid: "G1", author: { member_openid: "M1" }, content: "<@!BOT1> 你好", mentions: [{ id: "BOT1", is_you: true }],
    message_reference: { message_id: "REFIDX_q1" }, message_type: 103,
    msg_elements: [{ content: "quoted text", attachments: [{ url: "cdn.test/q.png" }] }],
    message_scene: { ext: ["msg_idx=REFIDX_q1"] },
    attachments: [{ content_type: "image/png", filename: "a.png", url: "cdn.test/a.png", size: 12 }],
    timestamp: "2026-01-01T00:00:00+08:00",
  } });
  await waitFor(() => h.delivered.length === 1);
  const group = h.delivered[0].event;
  assert.equal(group.kind, "group");
  assert.equal(group.conversationId, "G1");
  assert.equal(group.senderId, "M1");
  assert.equal(group.messageId, "gm1");
  assert.equal(group.text, "你好");
  assert.equal(group.mentioned, true);
  assert.equal(group.atMentioned, true);
  assert.equal(group.hasMedia, true);
  assert.equal(group.replyTo, "REFIDX_q1");
  assert.deepEqual(group.quote, { messageId: "REFIDX_q1", text: "quoted text", hasMedia: true });
  const attachments = await h.delivered[0].options.collectAttachments(LIMITS);
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.equal(attachments[0].filename, "a.png");
  assert.deepEqual(attachments[0].data, PNG_1X1);

  socket.server({ op: 0, s: 3, t: "GROUP_MESSAGE_CREATE", d: { id: "gm2", group_openid: "G1", author: { member_openid: "M1", member_nickname: "群友" }, content: "闲聊", mentions: [], attachments: [] } });
  await waitFor(() => h.delivered.length === 2);
  assert.equal(h.delivered[1].event.mentioned, false);
  assert.equal(h.delivered[1].event.atMentioned, false);
  assert.equal(h.delivered[1].event.text, "闲聊");
  assert.equal(h.delivered[1].event.senderName, "群友");
  assert.equal(h.delivered[1].event.hasMedia, false);

  socket.server({ op: 0, s: 4, t: "C2C_MESSAGE_CREATE", d: { id: "c1", author: { user_openid: "U1", username: "Alice" }, content: "私聊你好", attachments: [] } });
  await waitFor(() => h.delivered.length === 3);
  const c2c = h.delivered[2].event;
  assert.equal(c2c.kind, "direct");
  assert.equal(c2c.conversationId, "U1");
  assert.equal(c2c.senderId, "U1");
  assert.equal(c2c.senderName, "Alice");
  assert.equal(c2c.mentioned, false);
  assert.equal(c2c.atMentioned, false);
  assert.equal(c2c.text, "私聊你好");

  socket.server({ op: 0, s: 5, t: "AT_MESSAGE_CREATE", d: { id: "a1", channel_id: "C1", guild_id: "GUILD1", author: { id: "U2", username: "Bob" }, content: "<@!BOT1> 频道问", mentions: [{ id: "BOT1" }], attachments: [] } });
  await waitFor(() => h.delivered.length === 4);
  const guild = h.delivered[3].event;
  assert.equal(guild.kind, "group");
  assert.equal(guild.conversationId, "C1");
  assert.equal(guild.senderId, "U2");
  assert.equal(guild.senderName, "Bob");
  assert.equal(guild.mentioned, true);
  assert.equal(guild.atMentioned, true);
  assert.equal(guild.text, "频道问");

  socket.server({ op: 0, s: 6, t: "DIRECT_MESSAGE_CREATE", d: { id: "d1", guild_id: "DMS1", channel_id: "DCH1", author: { id: "U3", username: "Carol" }, content: "频道私信", attachments: [] } });
  await waitFor(() => h.delivered.length === 5);
  const dm = h.delivered[4].event;
  assert.equal(dm.kind, "direct");
  assert.equal(dm.conversationId, "DMS1");
  assert.equal(dm.senderId, "U3");
  assert.equal(dm.mentioned, false);
  assert.equal(dm.atMentioned, false);
  assert.equal(dm.text, "频道私信");

  // 服务端心跳请求（op=1）要回 op=1
  const beforeHeartbeat = socket.json().filter((frame) => frame.op === 1).length;
  socket.server({ op: 1, d: null });
  await waitFor(() => socket.json().filter((frame) => frame.op === 1).length > beforeHeartbeat);
  h.client.stop();
  await flush();
});

test("QQ 官方出站：群聊/单聊文本切分与首段引用、被动回复失败回退主动发送、REFIDX 引用", async () => {
  const h = qqHarness({}, { failPassiveOnce: true });
  const signal = new AbortController().signal;
  const text = "字".repeat(3600);
  await h.client.send({ channel: "hub-qqofficial", account: "acc", peer: "group:G1:u1", sessionId: "s", text, deliveryId: "d", replyTo: "m1" } as any, { signal });
  let sends = h.calls.filter((call) => call.path === "/v2/groups/G1/messages");
  // 首段因 failPassiveOnce 走一次失败 + 一次去 msg_id 重试，再加后两段，共 4 次调用
  assert.equal(sends.length, 4);
  assert.equal(sends[0].body.msg_id, "m1");
  assert.equal(typeof sends[0].body.msg_seq, "number");
  assert.equal(sends[0].body.content.length, 1700);
  assert.equal("msg_id" in sends[1].body, false, "失败重试去掉 msg_id");
  assert.equal(sends[1].body.msg_seq !== sends[0].body.msg_seq, true);
  assert.equal("msg_id" in sends[2].body, false, "后续分段不重复引用");
  assert.equal(sends[2].body.content.length, 1700);
  assert.equal(sends[3].body.content.length, 200);

  await h.client.send({ channel: "hub-qqofficial", account: "acc", peer: "direct:U1", sessionId: "s", text: "单聊回复", deliveryId: "d", replyTo: "REFIDX_abc" } as any, { signal });
  const direct = h.calls.filter((call) => call.path === "/v2/users/U1/messages");
  assert.equal(direct.length, 1);
  assert.equal(direct[0].body.content, "单聊回复");
  assert.equal(direct[0].body.msg_id, "REFIDX_abc");
  assert.deepEqual(direct[0].body.message_reference, { message_id: "REFIDX_abc" });
  assert.equal(direct[0].body.msg_type, 0);
  h.client.stop();
});

test("QQ 官方出站媒体：群聊图片上传 file_type=1 + msg_type=7、语音 file_type=3、语音失败回退文本", async () => {
  const h = qqHarness();
  const signal = new AbortController().signal;
  const png = Buffer.from(PNG_1X1).toString("base64");
  await h.client.send(
    { channel: "hub-qqofficial", account: "acc", peer: "group:G1", sessionId: "s", text: "原长文", deliveryId: "d", replyTo: "m3" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: png, filename: "reply-1.png" }], imageApplied: true },
  );
  let uploads = h.calls.filter((call) => call.path === "/v2/groups/G1/files");
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].body.file_type, 1);
  assert.equal(uploads[0].body.file_data, png);
  assert.equal(uploads[0].body.srv_send_msg, false);
  const mediaSend = h.calls.filter((call) => call.path === "/v2/groups/G1/messages").at(-1)!;
  assert.equal(mediaSend.body.msg_type, 7);
  assert.deepEqual(mediaSend.body.media, { file_uuid: "fu-1", file_info: "fi-1", ttl: 3600 });
  assert.equal(mediaSend.body.msg_id, "m3");
  assert.equal(typeof mediaSend.body.msg_seq, "number");
  assert.equal(mediaSend.body.content, undefined);

  const wav = Buffer.from("RIFF....WAVEfmt ", "ascii").toString("base64");
  await h.client.send(
    { channel: "hub-qqofficial", account: "acc", peer: "direct:U1", sessionId: "s", text: "原语音文本", deliveryId: "d2" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: wav }, ttsApplied: true },
  );
  uploads = h.calls.filter((call) => call.path === "/v2/users/U1/files");
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].body.file_type, 3);
  assert.equal(uploads[0].body.file_name, "reply.wav");
  const voiceSend = h.calls.filter((call) => call.path === "/v2/users/U1/messages").at(-1)!;
  assert.equal(voiceSend.body.msg_type, 7);
  assert.equal(h.calls.filter((call) => call.path === "/v2/users/U1/messages").some((call) => call.body.content === "原语音文本"), false, "voice_only 成功时不发文本");

  // 语音上传失败：自动回退为原文本发送
  const failed = qqHarness({}, { failFileType: 3 });
  await failed.client.send(
    { channel: "hub-qqofficial", account: "acc", peer: "direct:U1", sessionId: "s", text: "回退文本", deliveryId: "d3" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: wav }, ttsApplied: true },
  );
  const fallback = failed.calls.filter((call) => call.path === "/v2/users/U1/messages").at(-1)!;
  assert.equal(fallback.body.content, "回退文本");
  assert.equal(fallback.body.msg_type, 0);
  h.client.stop();
  failed.client.stop();
});

test("QQ 官方出站频道/频道私信：文本不走 msg_type、图片 multipart file_image、语音回退文本", async () => {
  const h = qqHarness();
  const signal = new AbortController().signal;
  // 先记录频道场景（AT_MESSAGE_CREATE → group:C1 为 guild 频道）
  await h.client.handleEvent("AT_MESSAGE_CREATE", { id: "in1", channel_id: "C1", author: { id: "U2", username: "Bob" }, content: "<@!BOT1> 问", mentions: [{ id: "BOT1" }], attachments: [] });
  await h.client.send({ channel: "hub-qqofficial", account: "acc", peer: "group:C1:U2", sessionId: "s", text: "频道回复", deliveryId: "d", replyTo: "in1" } as any, { signal });
  const guildText = h.calls.filter((call) => call.path === "/channels/C1/messages").at(-1)!;
  assert.equal(guildText.body.content, "频道回复");
  assert.equal(guildText.body.msg_id, "in1");
  assert.equal("msg_type" in guildText.body, false);
  assert.equal("msg_seq" in guildText.body, false);

  const png = Buffer.from(PNG_1X1).toString("base64");
  await h.client.send(
    { channel: "hub-qqofficial", account: "acc", peer: "group:C1", sessionId: "s", text: "", deliveryId: "d2", replyTo: "in1" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: png, filename: "a.png" }], imageApplied: true },
  );
  const formCall = h.calls.filter((call) => call.path === "/channels/C1/messages" && call.form).at(-1)!;
  assert.ok(formCall.form);
  assert.equal(formCall.form!.get("msg_id"), "in1");
  const file = formCall.form!.get("file_image") as File;
  assert.ok(file instanceof Blob);
  assert.equal(file.name, "a.png");
  assert.equal(file.type, "image/png");

  // 频道私信场景：DIRECT_MESSAGE_CREATE 的 guild_id 记在 direct:DMS1
  await h.client.handleEvent("DIRECT_MESSAGE_CREATE", { id: "in2", guild_id: "DMS1", channel_id: "DCH1", author: { id: "U3" }, content: "私信", attachments: [] });
  await h.client.send(
    { channel: "hub-qqofficial", account: "acc", peer: "direct:DMS1", sessionId: "s", text: "备用文本", deliveryId: "d3" } as any,
    { signal },
    { text: "", voice: { mime: "audio/wav", base64: png }, ttsApplied: true },
  );
  const dms = h.calls.filter((call) => call.path === "/dms/DMS1/messages").at(-1)!;
  assert.equal(dms.body.content, "备用文本");
  await assert.rejects(() => h.client.send({ channel: "hub-qqofficial", account: "acc", peer: "bad-peer", text: "x" } as any, { signal }), /peer 格式无效/);
  h.client.stop();
});

test("QQ 官方机器人未配置/停用/鉴权失败上报状态且不泄露密钥，testQQOfficial 验证凭据", async () => {
  const controller = new AbortController();
  const reports: Array<{ state: string; detail: string }> = [];
  const child: any = { deliver: async () => ({ action: "dispatch" }), report: async (state: string, detail = "") => { reports.push({ state, detail }); }, revoke: async () => true };
  const logger = { info() {}, warn() {}, error() {} };
  const disabled = new QQOfficialClient({ settings: sanitize({ enabled: false, appId: APP_ID, appSecret: SECRET }), child, logger, signal: controller.signal });
  await disabled.start();
  assert.equal(reports.at(-1)?.state, "disabled");
  disabled.stop();
  const missing = new QQOfficialClient({ settings: sanitize({ enabled: true, appId: "", appSecret: "" }), child, logger, signal: controller.signal });
  await missing.start();
  assert.equal(reports.at(-1)?.state, "error");
  assert.match(reports.at(-1)?.detail ?? "", /缺少 appId/);
  missing.stop();

  const failing = qqHarness({}, { failToken: true });
  await failing.client.start();
  await waitFor(() => failing.reports.some((report) => report.state === "error"));
  const errorReport = failing.reports.find((report) => report.state === "error")!;
  assert.match(errorReport.detail, /获取 QQ 官方 access_token 失败/);
  assert.equal(errorReport.detail.includes(SECRET), false, "错误信息不能泄露 appSecret");
  await waitFor(() => failing.reports.some((report) => report.state === "reconnecting"));
  failing.client.stop();

  const okFetch = async (url: string) => {
    if (url === TOKEN_URL) return jsonResponse({ access_token: "TOK", expires_in: "7200" });
    return jsonResponse({ id: "BOT1", username: "mybot" });
  };
  const ok = await testQQOfficial({ ...DEFAULTS, appId: APP_ID, appSecret: SECRET, apiBase: BASE, tokenUrl: TOKEN_URL }, okFetch as any);
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /mybot · BOT1/);
  const bad = await testQQOfficial({ ...DEFAULTS, appId: APP_ID, appSecret: SECRET, apiBase: BASE, tokenUrl: TOKEN_URL }, (async () => jsonResponse({ message: "invalid " + SECRET }, 401)) as any);
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  const missingConfig = await testQQOfficial(sanitize({}));
  assert.equal(missingConfig.ok, false);
  assert.match(missingConfig.detail, /缺少 appId/);
});

test("QQ 官方机器人设置页：多账号卡片、AppSecret 不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "qq-main", ...sanitize({ appId: "1001", appSecret: "QQ-PAGE-SECRET-999" }) },
    { id: "qq-alt", ...sanitize({ appId: "1002", appSecret: "QQ-PAGE-SECRET-888", sandbox: true }) },
  ];
  const saved: any[] = [];
  registerQQOfficialPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "qq-main", state: "online", detail: "Gateway 已连接", identity: "mybot · BOT1", permission: "full", persona: "active", registered: true, counts: { received: 2, dispatched: 1, dropped: 1, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "qq-main", detail: id === "qq-main" ? "连接成功：mybot · BOT1" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["QQ 官方机器人", "账号 ID（唯一标识", "AppID", "AppSecret", "Access Token 地址", "群聊与消息列表单聊", "频道私信", "保存全部账号并应用", "QQ 开放平台准备", "qq-main", "qq-alt"]) {
    assert.ok(page.body.includes(label), "页面应包含：" + label);
  }
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes("QQ-PAGE-SECRET-999"), false);
  assert.equal(page.body.includes("QQ-PAGE-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [
      { id: "qq-main", requestTimeoutMs: 9000 },
      { id: "qq-alt", appId: "1002", requestTimeoutMs: 5000, appSecret: "NEW-QQ-PAGE-SECRET" },
    ] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].requestTimeoutMs, 9000);
  assert.equal(accounts[0].appSecret, "QQ-PAGE-SECRET-999", "密钥未提交时保留原值");
  assert.equal(accounts[1].appSecret, "NEW-QQ-PAGE-SECRET");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "mybot · BOT1");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "qq-main" } });
  assert.equal(test.json.ok, true);
  const channel = await callHandler(env.apis.find((api) => api.path.endsWith("api/channel-enabled"))!.handler, { body: { enabled: false } });
  assert.equal(channel.json.ok, true);
});
