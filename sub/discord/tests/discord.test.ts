/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DiscordClient, displayName, extractDiscordText, imageAttachments, safeError, testDiscord } from "../src/bot.ts";
import { DEFAULT_INTENTS, DEFAULTS, configured, mergeAccounts, parseConfig, redactAccounts, sanitize } from "../src/config.ts";
import { registerDiscordPage } from "../src/page.ts";
import { bytesResponse, callHandler, fakeContext, fakeHub, fakeTimers, flush, FakeSocket, jsonResponse, PNG_1X1 } from "../../../tests/helpers.ts";

const SECRET = "DC-PAGE-SECRET-999";
const BASE = "https://dc.test/api/v10";

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("等待条件超时");
}

test("Discord 账号配置：旧单账号迁移、accounts 列表与密钥合并，默认 intents 含 Message Content", () => {
  const legacy = parseConfig({ botToken: " " + SECRET + " ", apiBase: BASE + "/", account: " acc ", requestTimeoutMs: 1 });
  assert.equal(legacy.accounts.length, 1);
  assert.equal(legacy.accounts[0].id, "acc");
  assert.equal(legacy.accounts[0].botToken, SECRET);
  assert.equal(legacy.accounts[0].apiBase, BASE);
  assert.equal(legacy.accounts[0].requestTimeoutMs, 2000);
  assert.equal(parseConfig({ enabled: false }).accounts[0].id, "default");
  assert.equal(parseConfig({}).accounts.length, 0);
  const parsed = parseConfig({ accounts: [{ id: "dc-a", botToken: "tok-a" }, { id: "dc-a", botToken: "dup" }, { id: "bad id" }] });
  assert.equal(parsed.accounts.length, 1);
  const merged = mergeAccounts(parsed.accounts, [{ id: "dc-a", requestTimeoutMs: 9000 }, { id: "dc-b", botToken: "tok-b" }]);
  assert.equal(merged[0].botToken, "tok-a");
  assert.equal(merged[0].requestTimeoutMs, 9000);
  assert.equal(merged[1].botToken, "tok-b");
  assert.equal(redactAccounts(merged)[0].botToken, "saved");
  assert.equal(sanitize({ apiBase: "ftp://bad" }).apiBase, DEFAULTS.apiBase);
  assert.equal(configured(sanitize({})).ok, false);
  assert.equal(configured(merged[0]).ok, true);
  assert.equal(DEFAULT_INTENTS, 37377);
  assert.equal((DEFAULT_INTENTS & 512) !== 0, true, "GUILD_MESSAGES");
  assert.equal((DEFAULT_INTENTS & 4096) !== 0, true, "DIRECT_MESSAGES");
  assert.equal((DEFAULT_INTENTS & 32768) !== 0, true, "MESSAGE_CONTENT");
});

test("Discord 文本解析：清理 <@id>/<@!id>、mentions 判定、其它用户 mention 保留", () => {
  let parsed = extractDiscordText("<@999> 你好  <@999>", "999");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "你好");
  parsed = extractDiscordText("hey <@!999> there", "999");
  assert.equal(parsed.mentioned, true);
  assert.equal(parsed.text, "hey there");
  parsed = extractDiscordText("普通内容", "999", [{ id: "999" }]);
  assert.equal(parsed.mentioned, true);
  parsed = extractDiscordText("<@123> 你好", "999");
  assert.equal(parsed.mentioned, false);
  assert.equal(parsed.text, "<@123> 你好");
  assert.equal(extractDiscordText("", "999").text, "");
  assert.equal(displayName({ global_name: "Alice", username: "alice" }), "Alice");
  assert.equal(displayName({ username: "alice" }), "alice");
  assert.equal(safeError(new Error("token " + SECRET), SECRET).includes(SECRET), false);
});

test("Discord 图片附件筛选：image/* 或图片扩展名，支持 proxy_url 兜底与 16 张上限", () => {
  const list = imageAttachments({
    attachments: [
      { filename: "a.png", content_type: "image/png", url: "https://cdn.test/a.png", size: 1 },
      { filename: "b.jpg", url: "https://cdn.test/b.jpg" },
      { filename: "c.txt", content_type: "text/plain", url: "https://cdn.test/c.txt" },
      { filename: "d.webp", content_type: "image/webp", proxy_url: "https://media.test/d.webp" },
      { filename: "e.png", content_type: "image/png", url: "ftp://bad/e.png" },
      { filename: "f.gif", content_type: "image/gif", url: "https://cdn.test/f.gif" },
    ],
  });
  assert.deepEqual(list.map((item) => item.url), ["https://cdn.test/a.png", "https://cdn.test/b.jpg", "https://media.test/d.webp", "https://cdn.test/f.gif"]);
  const many = imageAttachments({ attachments: Array.from({ length: 30 }, (_, i) => ({ filename: i + ".png", content_type: "image/png", url: "https://cdn.test/" + i + ".png" })) });
  assert.equal(many.length, 16);
});

function discordHarness(overrides: Record<string, any> = {}, fetchOverrides: { meFail?: boolean; gatewayUrl?: string } = {}) {
  const settings = { ...DEFAULTS, ...sanitize(overrides), botToken: (overrides.botToken ?? SECRET), apiBase: BASE };
  const clock = fakeTimers();
  const sockets: FakeSocket[] = [];
  const calls: Array<{ method: string; path: string; body: any; auth: string; form?: FormData | null }> = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    const body = !isForm && init.body ? JSON.parse(String(init.body)) : null;
    const path = parsed.pathname + parsed.search;
    calls.push({ method, path, body, auth: String(init.headers?.Authorization ?? init.headers?.authorization ?? ""), form: isForm ? init.body : null });
    if (path === "/api/v10/gateway/bot") return jsonResponse({ url: fetchOverrides.gatewayUrl ?? "wss://gw.test" });
    if (path === "/api/v10/users/@me") {
      if (fetchOverrides.meFail) return jsonResponse({ message: "401: Unauthorized" }, 401);
      return jsonResponse({ id: "999", username: "mybot" });
    }
    if (method === "POST" && /^\/api\/v10\/channels\/[^/]+\/messages$/.test(path)) return jsonResponse({ id: "sent-" + calls.length });
    if (parsed.hostname === "cdn.test") {
      if (parsed.pathname === "/a.png") return bytesResponse(PNG_1X1);
      const text = new TextEncoder().encode("cdn-bytes:" + parsed.pathname);
      return bytesResponse(text, 200, { "content-length": String(text.length) });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  const delivered: Array<{ event: any; options: any }> = [];
  const reports: Array<{ state: string; detail: string; identity: string }> = [];
  const revokes: Array<{ messageId: string; conversationId: string | undefined }> = [];
  const child: any = {
    deliver: async (event: any, opts: any) => { delivered.push({ event, options: opts }); return { action: "dispatch" }; },
    report: async (state: string, detail = "", identity = "") => { reports.push({ state, detail, identity }); },
    revoke: async (messageId: string, conversationId?: string) => { revokes.push({ messageId, conversationId }); return true; },
  };
  const client = new DiscordClient({
    settings, child, logger: { info() {}, warn() {}, error() {} }, signal: new AbortController().signal,
    fetch: fetchImpl, timers: clock.timers, now: () => 1_700_000_000_000,
    makeSocket: (url: string) => { const socket = new FakeSocket(); socket.url = url; sockets.push(socket); return socket; },
    sleep: async (_ms: number, signal: AbortSignal) => {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  });
  return { client, sockets, calls, delivered, reports, revokes, clock };
}

test("Discord Gateway：Hello → Identify → 心跳 → READY → MESSAGE_CREATE 入站与图片懒加载", async () => {
  const h = discordHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  assert.equal(socket.url, "wss://gw.test/?v=10&encoding=json");
  socket.open();
  await flush();
  assert.equal(socket.json().length, 0, "等待 Hello 前不应发 Identify");
  socket.server({ op: 10, d: { heartbeat_interval: 500 } });
  await flush();
  const identify = socket.json()[0];
  assert.equal(identify.op, 2);
  assert.equal(identify.d.token, SECRET);
  assert.equal(identify.d.intents, 37377);
  assert.equal(typeof identify.d.properties.browser, "string");
  // 心跳 + ACK
  await h.clock.advance(500);
  const heartbeat = socket.json().find((item) => item.op === 1);
  assert.ok(heartbeat);
  assert.equal(heartbeat.d, null);
  socket.server({ op: 11, d: null });
  socket.server({ op: 0, s: 1, t: "READY", d: { session_id: "sess1", resume_gateway_url: "wss://resume.test", user: { id: "999", username: "mybot" } } });
  await flush();
  assert.ok(h.reports.some((report) => report.state === "online" && report.identity === "@mybot · 999"));
  assert.equal(h.client.botId, "999");
  socket.server({
    op: 0, s: 2, t: "MESSAGE_CREATE",
    d: {
      id: "m1", channel_id: "555", guild_id: "777", type: 0, content: "<@999> 看这张",
      author: { id: "42", username: "alice", global_name: "Alice", bot: false }, mentions: [{ id: "999" }],
      attachments: [{ id: "a", filename: "a.png", content_type: "image/png", url: "https://cdn.test/a.png", size: 100 }],
      timestamp: "2026-01-01T00:00:00.000Z",
    },
  });
  await waitFor(() => h.delivered.length === 1);
  const event = h.delivered[0].event;
  assert.equal(event.kind, "group");
  assert.equal(event.conversationId, "555");
  assert.equal(event.senderId, "42");
  assert.equal(event.senderName, "Alice");
  assert.equal(event.messageId, "m1");
  assert.equal(event.mentioned, true);
  assert.equal(event.atMentioned, true);
  assert.equal(event.text, "看这张");
  assert.equal(event.hasMedia, true);
  assert.equal(event.timestamp, Date.parse("2026-01-01T00:00:00.000Z"));
  const attachments = await h.delivered[0].options.collectAttachments({ image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 0, maxAttachments: 32 });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, "image");
  assert.equal(attachments[0].filename, "a.png");
  assert.deepEqual(attachments[0].data, PNG_1X1);
  h.client.stop();
  assert.equal(socket.closedWith, 1000);
  await flush();
});

test("Discord 附件归一化：图片/音频/文件/视频按类型交出，视频在 limits.video 内下载字节", async () => {
  const h = discordHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  socket.open();
  socket.server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  socket.server({ op: 0, s: 1, t: "READY", d: { session_id: "s1", user: { id: "999", username: "mybot" } } });
  await flush();
  socket.server({
    op: 0, s: 2, t: "MESSAGE_CREATE",
    d: {
      id: "m2", channel_id: "555", guild_id: "777", type: 0, content: "",
      author: { id: "42", username: "alice", bot: false },
      attachments: [
        { id: "i1", filename: "a.png", content_type: "image/png", url: "https://cdn.test/a.png", size: 100 },
        { id: "a1", filename: "voice.ogg", content_type: "audio/ogg", url: "https://cdn.test/voice.ogg", size: 500 },
        { id: "f1", filename: "note.txt", content_type: "text/plain", url: "https://cdn.test/note.txt", size: 12 },
        { id: "v1", filename: "clip.mp4", content_type: "video/mp4", url: "https://cdn.test/clip.mp4", size: 999999 },
      ],
      timestamp: "2026-01-01T00:00:00Z",
    },
  });
  await waitFor(() => h.delivered.length === 1);
  const event = h.delivered[0].event;
  assert.equal(event.text, "", "媒体占位由父插件统一生成");
  assert.equal(event.hasMedia, true);
  const attachments = await h.delivered[0].options.collectAttachments({ image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1024 * 1024, video: 32 * 1024 * 1024, maxAttachments: 32 });
  assert.deepEqual(attachments.map((item: any) => item.kind), ["image", "audio", "file", "video"]);
  assert.deepEqual(attachments[0].data, PNG_1X1);
  assert.equal(attachments[1].mime, "audio/ogg");
  assert.ok(attachments[1].data instanceof Uint8Array);
  assert.equal(attachments[2].filename, "note.txt");
  assert.ok(attachments[2].data instanceof Uint8Array);
  assert.ok(attachments[3].data instanceof Uint8Array, "视频在 limits.video 内下载字节");
  assert.equal(h.calls.some((call) => call.path === "/clip.mp4"), true, "视频下载");
  h.client.stop();
});

test("DiscordClient 出站 TTS：voice_only 以 multipart 上传语音文件；voice_and_text 再发文本", async () => {
  const h = discordHarness();
  const signal = new AbortController().signal;
  const plan = { text: "", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true };
  await h.client.send({ channel: "hub-discord", account: "default", peer: "direct:555", sessionId: "s", text: "原文本", deliveryId: "d", replyTo: "111222333" } as any, { signal }, plan);
  const posts = h.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 1);
  assert.ok(posts[0].form);
  assert.match(String(posts[0].form!.get("payload_json")), /111222333/);
  const file = posts[0].form!.get("files[0]") as File;
  assert.ok(file instanceof Blob);
  assert.equal(file.type, "audio/wav");
  assert.equal(file.name, "reply.wav");
  assert.equal(h.calls.some((call) => call.body?.content), false, "voice_only 不发文本");
  await h.client.send({ channel: "hub-discord", account: "default", peer: "direct:555", sessionId: "s", text: "原文本", deliveryId: "d2", replyTo: "111222333" } as any, { signal }, { text: "文字版", voice: { mime: "audio/wav", base64: "UklGRg==" }, ttsApplied: true });
  const textCall = h.calls.find((call) => call.body?.content === "文字版");
  assert.ok(textCall);
  assert.equal("message_reference" in (textCall!.body ?? {}), false, "语音已引用，文本不再重复引用");
  assert.equal(h.calls.filter((call) => call.method === "POST").length, 3);
});

test("DiscordClient 出站图片计划：multipart 上传图片，首张带引用，多页与文字版顺序正确", async () => {
  const h = discordHarness();
  const signal = new AbortController().signal;
  await h.client.send(
    { channel: "hub-discord", account: "default", peer: "group:555:42", sessionId: "s", text: "原长文", deliveryId: "d", replyTo: "111222333" } as any,
    { signal },
    { text: "", images: [{ mime: "image/png", base64: "iVBORw0KGgo=", filename: "reply-1.png" }, { mime: "image/png", base64: "AAAA" }], imageApplied: true },
  );
  let posts = h.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 2);
  const firstPayload = JSON.parse(String(posts[0].form?.get("payload_json")));
  assert.deepEqual(firstPayload.message_reference, { message_id: "111222333", fail_if_not_exists: false });
  assert.deepEqual(firstPayload.allowed_mentions, { parse: [] });
  const firstFile = posts[0].form?.get("files[0]") as File;
  assert.ok(firstFile instanceof Blob);
  assert.equal(firstFile.type, "image/png");
  assert.equal(firstFile.name, "reply-1.png");
  const secondPayload = JSON.parse(String(posts[1].form?.get("payload_json")));
  assert.equal("message_reference" in secondPayload, false, "第二页不重复引用");
  assert.equal((posts[1].form?.get("files[0]") as File).name, "reply.png");
  // 图片 + 文字版：先图片（占引用），后文字（不重复引用）
  await h.client.send(
    { channel: "hub-discord", account: "default", peer: "direct:555", sessionId: "s", text: "长文", deliveryId: "d2", replyTo: "111222333" } as any,
    { signal },
    { text: "文字版", images: [{ mime: "image/png", base64: "BBBB" }] },
  );
  posts = h.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 4);
  const thirdPayload = JSON.parse(String(posts[2].form?.get("payload_json")));
  assert.equal(thirdPayload.message_reference.message_id, "111222333");
  assert.equal(posts[3].form, null);
  assert.equal(posts[3].body.content, "文字版");
  assert.equal("message_reference" in posts[3].body, false);
});

test("Discord Gateway 断线后 Resume：保留 session_id 与 seq，Hello 后发 op 6", async () => {
  const h = discordHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const first = h.sockets[0];
  first.open();
  first.server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  first.server({ op: 0, s: 1, t: "READY", d: { session_id: "sess1", user: { id: "999", username: "mybot" } } });
  await waitFor(() => h.reports.some((report) => report.state === "online"));
  first.close(4000);
  await waitFor(() => h.sockets.length === 2, 3000);
  const second = h.sockets[1];
  second.open();
  second.server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  const resume = second.json().find((item) => item.op === 6);
  assert.ok(resume, "重连应发送 Resume 而不是重新 Identify");
  assert.deepEqual(resume.d, { token: SECRET, session_id: "sess1", seq: 1 });
  assert.equal(second.json().some((item) => item.op === 2), false);
  second.server({ op: 0, s: 3, t: "RESUMED", d: {} });
  await flush();
  assert.ok(h.reports.some((report) => report.state === "online" && report.detail === "Gateway 已恢复"));
  h.client.stop();
});

test("Discord Gateway 关闭码 4014/4004 给出可操作错误并清空 session", async () => {
  const first = discordHarness();
  await first.client.start();
  await waitFor(() => first.sockets.length === 1);
  first.sockets[0].open();
  first.sockets[0].server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  first.sockets[0].server({ op: 0, s: 1, t: "READY", d: { session_id: "s1", user: { id: "999", username: "bot" } } });
  await flush();
  first.sockets[0].close(4014);
  await waitFor(() => first.reports.some((report) => report.state === "reconnecting" && /Message Content Intent/.test(report.detail)));
  first.client.stop();
  const second = discordHarness();
  await second.client.start();
  await waitFor(() => second.sockets.length === 1);
  second.sockets[0].open();
  second.sockets[0].server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  second.sockets[0].server({ op: 0, s: 1, t: "READY", d: { session_id: "s1", user: { id: "999", username: "bot" } } });
  await flush();
  second.sockets[0].close(4004);
  await waitFor(() => second.reports.some((report) => report.state === "reconnecting" && /botToken 无效/.test(report.detail)));
  second.client.stop();
});

test("Discord 入站：私信、忽略机器人、引用机器人视作 @、引用正文作为背景资料", async () => {
  const h = discordHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  socket.open();
  socket.server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  socket.server({ op: 0, s: 1, t: "READY", d: { session_id: "s1", user: { id: "999", username: "mybot" } } });
  await flush();
  // 机器人自己/其他机器人忽略
  socket.server({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "x1", channel_id: "c", guild_id: "g", type: 0, content: "self", author: { id: "999", bot: true } } });
  socket.server({ op: 0, s: 3, t: "MESSAGE_CREATE", d: { id: "x2", channel_id: "c", guild_id: "g", type: 0, content: "other bot", author: { id: "111", bot: true } } });
  // 私信
  socket.server({ op: 0, s: 4, t: "MESSAGE_CREATE", d: { id: "d1", channel_id: "888", type: 0, content: "私信你好", author: { id: "42", username: "alice" }, timestamp: "2026-01-01T00:00:00Z" } });
  // 群聊：回复机器人消息（带引用内容）+ 回复机器人不带正文
  socket.server({
    op: 0, s: 5, t: "MESSAGE_CREATE",
    d: {
      id: "g1", channel_id: "555", guild_id: "777", type: 19, content: "继续",
      author: { id: "43", username: "bob" },
      referenced_message: { id: "q1", content: "上一条机器人回复", author: { id: "999" } },
    },
  });
  socket.server({ op: 0, s: 6, t: "MESSAGE_CREATE", d: { id: "g2", channel_id: "555", guild_id: "777", type: 0, content: "普通群消息", author: { id: "44", username: "carol" } } });
  await waitFor(() => h.delivered.length === 3);
  const direct = h.delivered[0].event;
  assert.equal(direct.kind, "direct");
  assert.equal(direct.conversationId, "888");
  assert.equal(direct.mentioned, false);
  assert.equal(direct.text, "私信你好");
  const reply = h.delivered[1].event;
  assert.equal(reply.kind, "group");
  assert.equal(reply.mentioned, true, "回复机器人消息视作 @");
  assert.equal(reply.atMentioned, false, "回复机器人消息不算明确 @，不固定引用");
  assert.equal(reply.text, "继续", "引用摘要不再拼进正文，改由父插件统一格式化");
  assert.equal(reply.replyTo, "q1");
  assert.equal(reply.quote.senderId, "999");
  assert.equal(reply.quote.text, "上一条机器人回复");
  const plain = h.delivered[2].event;
  assert.equal(plain.mentioned, false, "未 @ 的普通群消息交给父插件记历史");
  h.client.stop();
});

test("Discord 群触发增强：开头称呼 Bot 名、MESSAGE_DELETE/批量撤回转交 revoke", async () => {
  const h = discordHarness();
  await h.client.start();
  await waitFor(() => h.sockets.length === 1);
  const socket = h.sockets[0];
  socket.open();
  socket.server({ op: 10, d: { heartbeat_interval: 5000 } });
  await flush();
  socket.server({ op: 0, s: 1, t: "READY", d: { session_id: "s1", user: { id: "999", username: "mybot" } } });
  await flush();
  socket.server({
    op: 0, s: 2, t: "MESSAGE_CREATE",
    d: { id: "n1", channel_id: "555", guild_id: "777", type: 0, content: "mybot 你好", author: { id: "42", username: "alice" } },
  });
  socket.server({
    op: 0, s: 3, t: "MESSAGE_CREATE",
    d: { id: "n2", channel_id: "555", guild_id: "777", type: 0, content: "mybot2 你好", author: { id: "42", username: "alice" } },
  });
  await waitFor(() => h.delivered.length === 2);
  assert.equal(h.delivered[0].event.mentioned, true);
  assert.equal(h.delivered[0].event.atMentioned, false, "开头称呼 Bot 名不算明确 @");
  assert.equal(h.delivered[1].event.mentioned, false);
  // 发给 Bot 的消息不因名字只是前缀而误判；普通私信始终 mentioned=false
  socket.server({
    op: 0, s: 4, t: "MESSAGE_CREATE",
    d: { id: "n3", channel_id: "888", type: 0, content: "mybot 你好", author: { id: "42", username: "alice" } },
  });
  await waitFor(() => h.delivered.length === 3);
  assert.equal(h.delivered[2].event.kind, "direct");
  assert.equal(h.delivered[2].event.mentioned, false);
  // 单条删除 & 批量删除
  socket.server({ op: 0, s: 5, t: "MESSAGE_DELETE", d: { id: "m1", channel_id: "555" } });
  socket.server({ op: 0, s: 6, t: "MESSAGE_DELETE_BULK", d: { ids: ["m2", "m3"], channel_id: "555" } });
  await waitFor(() => h.revokes.length === 3);
  assert.deepEqual(h.revokes, [
    { messageId: "m1", conversationId: "555" },
    { messageId: "m2", conversationId: "555" },
    { messageId: "m3", conversationId: "555" },
  ]);
  h.client.stop();
});

test("DiscordClient 出站：1900 切分、首段引用、禁止 @everyone 解析、频道 ID 校验", async () => {
  const h = discordHarness();
  const signal = new AbortController().signal;
  const text = "b".repeat(4000);
  const response = await h.client.send({ channel: "hub-discord", account: "default", peer: "group:555:42", sessionId: "s", text, deliveryId: "d", replyTo: "111222333" } as any, { signal });
  void response;
  const sends = h.calls.filter((call) => call.method === "POST");
  assert.equal(sends.length, 3);
  assert.equal(sends[0].path, "/api/v10/channels/555/messages");
  assert.equal(sends[0].auth, "Bot " + SECRET);
  assert.equal(sends[0].body.content.length, 1900);
  assert.deepEqual(sends[0].body.message_reference, { message_id: "111222333", fail_if_not_exists: false });
  assert.deepEqual(sends[0].body.allowed_mentions, { parse: [] });
  assert.equal("message_reference" in sends[1].body, false);
  assert.equal(sends[2].body.content.length, 200);
  await assert.rejects(() => h.client.send({ channel: "hub-discord", account: "default", peer: "direct:notnumeric", text: "x" } as any, { signal }), /频道 ID 无效/);
  await assert.rejects(() => h.client.send({ channel: "hub-discord", account: "default", peer: "bad-peer", text: "x" } as any, { signal }), /peer 格式无效/);
});

test("DiscordClient 未配置/停用/鉴权失败上报状态且不泄露令牌；testDiscord 成功失败", async () => {
  const env = fakeContext();
  const reports: Array<{ state: string; detail: string }> = [];
  const child: any = { deliver: async () => ({ action: "dispatch" }), report: async (state: string, detail = "") => { reports.push({ state, detail }); } };
  const missing = new DiscordClient({ settings: sanitize({ enabled: true, botToken: "" }), child, logger: { info() {}, warn() {}, error() {} }, signal: env.ctx.signal, fetch: async () => jsonResponse({}) });
  await missing.start();
  assert.equal(reports.at(-1)?.state, "error");
  assert.match(reports.at(-1)?.detail ?? "", /缺少 botToken/);
  missing.stop();
  const disabled = new DiscordClient({ settings: sanitize({ enabled: false }), child, logger: { info() {}, warn() {}, error() {} }, signal: env.ctx.signal, fetch: async () => jsonResponse({}) });
  await disabled.start();
  assert.equal(reports.at(-1)?.state, "disabled");
  disabled.stop();
  const failing = discordHarness({}, { meFail: true });
  const ok = await testDiscord(failing.client.settings, async () => jsonResponse({ id: "999", username: "mybot" }));
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /@mybot/);
  const bad = await testDiscord(failing.client.settings, async () => jsonResponse({ message: "401: Unauthorized" }, 401));
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.includes(SECRET), false);
  assert.match(bad.detail, /Unauthorized/);
  const missingTest = await testDiscord(sanitize({}));
  assert.equal(missingTest.ok, false);
  assert.match(missingTest.detail, /缺少 botToken/);
});

test("Discord 设置页：多账号卡片、密钥不回显、保存与测试 API", async () => {
  const env = fakeContext();
  env.ctx.provide("channels-hub", fakeHub());
  let accounts = [
    { id: "dc-main", ...sanitize({ botToken: SECRET }) },
    { id: "dc-alt", ...sanitize({ botToken: "DC-ALT-SECRET-888" }) },
  ];
  const saved: any[] = [];
  registerDiscordPage({
    ctx: env.ctx,
    getAccounts: () => redactAccounts(accounts),
    saveAccounts: async (input) => { saved.push(input); accounts = mergeAccounts(accounts, input); },
    status: async () => ({ accounts: [
      { id: "dc-main", state: "online", detail: "Gateway 已连接", identity: "@mybot · 999", permission: "ask", persona: "active", registered: true, counts: { received: 1, dispatched: 1, dropped: 0, failed: 0 }, events: [], lastError: "" },
      { id: "dc-alt", state: "disabled", detail: "账号已停用", identity: "", permission: null, persona: null, registered: false, counts: { received: 0, dispatched: 0, dropped: 0, failed: 0 }, events: [], lastError: "" },
    ], events: [] }),
    test: async (id) => ({ ok: id === "dc-main", detail: id === "dc-main" ? "连接成功：@mybot · 999" : "账号不存在" }),
  });
  const page = await callHandler(env.pages[0].handler, { method: "GET" });
  assert.equal(page.status, 200);
  for (const label of ["Discord", "账号 ID（唯一标识", "Bot Token", "Discord API 地址", "REST 请求超时", "保存全部账号并应用", "添加账号", "dc-main", "dc-alt"]) assert.ok(page.body.includes(label), "页面应包含：" + label);
  assert.ok(page.body.includes("已保存（留空保持不变）"));
  assert.equal(page.body.includes(SECRET), false);
  assert.equal(page.body.includes("DC-ALT-SECRET-888"), false);
  const save = await callHandler(env.apis.find((api) => api.path.endsWith("api/settings"))!.handler, {
    body: { accounts: [{ id: "dc-main", requestTimeoutMs: 9000 }, { id: "dc-alt", botToken: "" }] },
  });
  assert.equal(save.status, 200);
  assert.equal(saved[0].length, 2);
  assert.equal(accounts[0].requestTimeoutMs, 9000);
  assert.equal(accounts[0].botToken, SECRET);
  assert.equal(accounts[1].botToken, "DC-ALT-SECRET-888");
  const status = await callHandler(env.apis.find((api) => api.path.endsWith("api/status"))!.handler, { body: {} });
  assert.equal(status.json.status.accounts[0].identity, "@mybot · 999");
  const test = await callHandler(env.apis.find((api) => api.path.endsWith("api/test"))!.handler, { body: { id: "dc-main" } });
  assert.equal(test.json.ok, true);
});
