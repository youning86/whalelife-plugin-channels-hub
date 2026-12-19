/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 真实 WhaleLife Linux 镜像端到端测试（父插件 + QQ 子插件 + 假 omni 听说读写插件）：
 *   Phase 1（纯文本）：
 *     - 验证父/子插件 active、子插件适配器 hub-qq 注册成功、OneBot 连接并上报父插件总览；
 *     - 注入三条 QQ 私聊：被屏蔽关键词（200）、不在白名单（201）、允许的 ping（200）；
 *       前两条不触发模型也不发送，第三条走完 宿主模型 → adapter.send → OneBot send_private_msg。
 *   Phase 2（媒体 + ASR/TTS，由外部测试脚本通过父插件设置页保存策略后触发）：
 *     - 父插件广播 policy-changed，子插件 permission off → ask、ttsMode off → voice_only；
 *     - 假 omni（听说读写）插件作为可选服务提供 transcribe / synthesize / read；
 *     - 注入 QQ 语音：子插件按 collect/submit 收集音频字节 → 父插件 ASR 转写进入模型上下文；
 *       voice_only 下父插件 TTS 合成 WAV → 子插件发 OneBot record 段；
 *     - 注入 QQ 文本文件：子插件收集文件字节 → 父插件只把原始文件缓存到 data/media/ 并把缓存路径交给模型（不展开正文、不调用 omni.read）→ 同样语音回复。
 *   - 核对父插件设置页/状态 API、配置落盘与宿主日志无 ERROR。
 *
 * 环境变量：
 *   WHALELIFE_IMAGE            默认 docker.lan/whalelife:latest
 *   WHALELIFE_TEST_PASSWORD    临时实例控制台密码（默认随机）
 */
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const image = process.env.WHALELIFE_IMAGE || "docker.lan/whalelife:latest";
const password = process.env.WHALELIFE_TEST_PASSWORD || randomBytes(12).toString("hex");
const container = `wl-channels-hub-test-${process.pid}-${Date.now().toString(36)}`;

const FAKE_OMNI = `export function apply(ctx) {
  ctx.provide("omni", {
    apiVersion: "1.0.0",
    featureEnabled: async () => true,
    transcribe: async (input) => {
      const bytes = Buffer.from(String(input && input.base64 || ""), "base64");
      return { text: "音频已被ASR转写（" + bytes.length + "字节）", engine: "fake-omni" };
    },
    synthesize: async (input) => {
      const text = String(input && input.text || "");
      if (!text) throw new Error("没有要合成的文字");
      return { mime: "audio/wav", base64: Buffer.from("RIFFfake-TTS-WAV").toString("base64"), bytes: 15, voice: "fake" };
    },
    read: async (input) => {
      const bytes = Buffer.from(String(input && input.base64 || ""), "base64");
      if (input && input.kind === "video") return { kind: "video", text: "视频已被omni处理（" + bytes.length + "字节）", filename: input.filename || "" };
      return { kind: "text", text: "omni文件资料：" + bytes.toString("utf8"), filename: input && input.filename || "" };
    },
  });
}
`;

const E2E_SERVER = `import http from "node:http";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { WebSocketServer } from "ws";

const state = { modelPrompts: [], sent: [], error: null, phase: "starting" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await wait(100);
  }
  throw new Error("等待超时：" + label);
}
async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2)).catch(() => {});
}

// 假 OpenAI 兼容模型服务：回 pong，并记录每次请求的提示词文本供断言 ASR/文件资料是否进入上下文
const modelServer = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  let json = {};
  try { json = JSON.parse(body || "{}"); } catch { /* ignore */ }
  const prompt = Array.isArray(json.messages)
    ? json.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")).join("\\n")
    : "";
  state.modelPrompts.push(prompt);
  if (json.stream === false) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "fake-1", object: "chat.completion", created: 1, model: "fake-model",
      choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] }) + "\\n\\n");
  res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\\n\\n");
  res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\\n\\n");
  res.end("data: [DONE]\\n\\n");
});
modelServer.listen(19001, "127.0.0.1");

// 假媒体文件服务：给 QQ record / file 段提供可下载 URL
const mediaServer = http.createServer((req, res) => {
  if (req.url === "/audio.wav") {
    const body = Buffer.from("fake-wav-data");
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": String(body.length) });
    res.end(body);
  } else if (req.url === "/note.txt") {
    const body = Buffer.from("文件里的内容", "utf8");
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(body.length) });
    res.end(body);
  } else {
    res.writeHead(404);
    res.end();
  }
});
mediaServer.listen(19003, "127.0.0.1");

const wss = new WebSocketServer({ host: "127.0.0.1", port: 3001, path: "/" });
let socket = null;
let loginSeen = false;
wss.on("connection", (ws) => {
  socket = ws;
  ws.on("message", (raw) => {
    let req;
    try { req = JSON.parse(String(raw)); } catch { return; }
    const action = req.action;
    let data = {};
    if (action === "get_login_info") { data = { user_id: 123456, nickname: "SnowLuma测试" }; loginSeen = true; }
    else if (action === "get_status") data = { online: true, good: true };
    else if (action === "send_private_msg" || action === "send_group_msg") {
      data = { message_id: 9001 };
      const segments = Array.isArray(req.params && req.params.message)
        ? req.params.message.map((seg) => ({
            type: seg && seg.type,
            text: String(seg && seg.data && seg.data.text || ""),
            file: String(seg && seg.data && seg.data.file || ""),
          }))
        : [];
      state.sent.push({
        action, userId: req.params && req.params.user_id, groupId: req.params && req.params.group_id,
        segments, text: segments.map((seg) => seg.text).filter(Boolean).join(" "),
      });
    }
    ws.send(JSON.stringify({ status: "ok", retcode: 0, data, echo: req.echo }));
  });
});

const privateEvent = (id, userId, segments) => ({
  post_type: "message", message_type: "private", sub_type: "friend", self_id: 123456,
  user_id: userId, message_id: id, time: Math.floor(Date.now() / 1000),
  sender: { user_id: userId, nickname: "用户" + userId },
  message: segments,
});
const textEvent = (id, userId, text) => privateEvent(id, userId, [{ type: "text", data: { text } }]);

async function main() {
  await waitUntil(() => socket && loginSeen, 40000, "OneBot 连接与 get_login_info");
  state.phase = "connected";
  await wait(1200);
  // 两条应被父插件过滤：屏蔽关键词、不在白名单
  socket.send(JSON.stringify(textEvent(501, 200, "这是 blocked 词")));
  socket.send(JSON.stringify(textEvent(502, 201, "未授权用户")));
  await wait(1500);
  state.phase = "filtered-checked";
  const filteredQuiet = state.modelPrompts.length === 0 && state.sent.length === 0;
  // 允许的用户 200 → 宿主模型（假模型回 pong）→ hub-qq adapter.send → OneBot 文本
  socket.send(JSON.stringify(textEvent(503, 200, "ping")));
  const pong = await waitUntil(
    () => state.sent.find((item) => item.action === "send_private_msg" && item.userId === 200 && item.text.includes("pong")),
    40000, "Phase 1 pong 文本回复",
  );
  const phase1 = {
    ok: Boolean(pong) && filteredQuiet && state.sent.length === 1 && state.modelPrompts.length >= 1,
    filteredQuiet, pong, modelRequests: state.modelPrompts.length, sent: state.sent.slice(),
    error: null,
  };
  if (!phase1.ok) phase1.error = "Phase 1 端到端断言未通过";
  await writeJson("/app/e2e-phase1.json", phase1);
  if (!phase1.ok) return;

  // 等待外部测试脚本通过父插件设置页保存策略（permission ask + ttsMode voice_only）并放置标记文件
  state.phase = "waiting-policy-update";
  {
    const flagDeadline = Date.now() + 60000;
    while (!existsSync("/app/policy-updated.flag")) {
      if (Date.now() > flagDeadline) throw new Error("等待 /app/policy-updated.flag 超时");
      await wait(100);
    }
  }
  state.phase = "media-phase";
  const sentBefore = state.sent.length;
  const promptsBefore = state.modelPrompts.length;
  const TTS_BASE64 = Buffer.from("RIFFfake-TTS-WAV").toString("base64");

  // 1) 音频：父插件 ASR 转写进入模型上下文；voice_only 下回复以 OneBot record 段发送
  socket.send(JSON.stringify(privateEvent(504, 200, [{ type: "record", data: { url: "http://127.0.0.1:19003/audio.wav", file: "audio.wav" } }])));
  await wait(2600);
  const personaPromptShown = state.modelPrompts.slice(promptsBefore).some((text) => text.includes("PERSONA-WORK-2026"));
  const audioPrompt = state.modelPrompts.slice(promptsBefore).find((text) => text.includes("【语音转写】音频已被ASR转写") && text.includes("PERSONA-WORK-2026"));
  const audioRecord = state.sent.slice(sentBefore).find((item) =>
    item.action === "send_private_msg" && item.userId === 200 && item.segments.some((seg) => seg.type === "record" && seg.file === "base64://" + TTS_BASE64));
  await writeJson("/app/e2e-audio.json", { phase: state.phase, audioPrompt: audioPrompt || null, audioRecord: audioRecord || null, modelRequests: state.modelPrompts.length, sent: state.sent.slice() });
  if (!audioPrompt || !audioRecord) {
    await writeJson("/app/e2e-result.json", {
      ok: false, phase: "audio", audioPrompt: audioPrompt || null, audioRecord: audioRecord || null, personaPromptShown,
      modelPrompts: state.modelPrompts.slice(-3), sent: state.sent, error: "音频 ASR、人格路由或 TTS 语音发送未通过",
    });
    return;
  }

  // 2) 文本文件：父插件只缓存原始文件并把缓存路径交给模型（不展开正文、不调用 omni.read）；同样以语音回复
  socket.send(JSON.stringify(privateEvent(505, 200, [{ type: "file", data: { url: "http://127.0.0.1:19003/note.txt", file: "note.txt", name: "note.txt", file_size: 18 } }])));
  await wait(2600);
  const filePrompt = state.modelPrompts.slice(promptsBefore).find((text) => {
    if (!text.includes("【文本文件已缓存：note.txt】") || !text.includes("PERSONA-WORK-2026")) return false;
    if (text.includes("文件里的内容") || text.includes("omni文件资料：")) return false;
    const cachedLine = text.split("\\n").find((line) => line.startsWith("路径：/app/plugins/channels-hub/data/media/") && line.endsWith("-note.txt"));
    return Boolean(cachedLine);
  });
  const cachedNoteLine = filePrompt && filePrompt.split("\\n").find((line) => line.startsWith("路径：/app/plugins/channels-hub/data/media/") && line.endsWith("-note.txt"));
  const cachedNotePath = cachedNoteLine ? cachedNoteLine.slice(3) : null;
  const replies = state.sent.slice(sentBefore).filter((item) => item.action === "send_private_msg" && item.userId === 200);
  const fileRecord = replies[1];
  const recordsOnly = replies.length === 2 && replies.every((item) => item.segments.length === 1 && item.segments[0].type === "record" && item.segments[0].file === "base64://" + TTS_BASE64 && !item.text);
  const ok = Boolean(filePrompt) && Boolean(fileRecord) && recordsOnly;
  await writeJson("/app/e2e-result.json", {
    ok, phase: "done",
    phase1,
    personaPromptShown,
    audioPromptShown: Boolean(audioPrompt), filePromptShown: Boolean(filePrompt), cachedNotePath,
    replies, modelRequests: state.modelPrompts.length,
    modelPromptsTail: state.modelPrompts.slice(-4).map((text) => text.slice(-400)),
    error: ok ? null : "Phase 2 媒体/ASR/TTS 端到端断言未通过",
  });
}
main().catch(async (error) => {
  const failure = { ok: false, phase: state.phase, error: String(error && error.stack || error), sent: state.sent };
  await writeJson("/app/e2e-phase1.json", failure);
  await writeJson("/app/e2e-result.json", failure);
});
`;

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: root,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    ...options,
  });
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function dockerLogs() {
  const result = run("docker", ["logs", container], { capture: true });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

async function waitFor(check, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(400);
  }
  throw new Error(`等待超时：${lastError?.message ?? "服务未就绪"}`);
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function main() {
  const dataDir = await mkdtemp(join(tmpdir(), "wl-channels-hub-"));
  const parentDir = join(dataDir, "plugins", "channels-hub");
  const qqDir = join(parentDir, "sub", "qq");
  const omniDir = join(dataDir, "plugins", "omni");
  await mkdir(join(parentDir, "data"), { recursive: true });
  await mkdir(join(qqDir, "data"), { recursive: true });
  await mkdir(omniDir, { recursive: true });
  await mkdir(join(dataDir, "config"), { recursive: true });
  await mkdir(join(dataDir, "memory", "personas"), { recursive: true });

  // 父插件与 QQ 子插件源码（不复制 node_modules、data、tests）
  await cp(join(root, "plugin.yaml"), join(parentDir, "plugin.yaml"));
  await cp(join(root, "index.ts"), join(parentDir, "index.ts"));
  await cp(join(root, "src"), join(parentDir, "src"), { recursive: true });
  await cp(join(root, "shared"), join(parentDir, "shared"), { recursive: true });
  await cp(join(root, "assets"), join(parentDir, "assets"), { recursive: true });
  await cp(join(root, "sub", "qq", "plugin.yaml"), join(qqDir, "plugin.yaml"));
  await cp(join(root, "sub", "qq", "index.ts"), join(qqDir, "index.ts"));
  await cp(join(root, "sub", "qq", "src"), join(qqDir, "src"), { recursive: true });
  // 假 omni（听说读写）插件：只提供父插件可选的 transcribe / synthesize / read 服务
  await writeFile(join(omniDir, "plugin.yaml"), [
    "id: omni",
    "name: 假听说读写（集成测试）",
    "description: 为 channels-hub 端到端测试提供假的 ASR/TTS/文件视频读取可选服务。",
    "version: 0.0.1",
    'apiVersion: "1.0.0"',
  ].join("\n") + "\n", "utf8");
  await writeFile(join(omniDir, "index.ts"), FAKE_OMNI, "utf8");

  await writeFile(join(parentDir, "data", "config.json"), JSON.stringify({
    schemaVersion: 1,
    channels: {
      qq: {
        enabled: true, direct: true, group: true, groupRequireMention: true, groupSession: "member",
        permission: "off", ttsMode: "off", allowUsers: ["200"], allowGroups: [], denyUsers: [], denyGroups: [], admins: ["200"],
        blockedKeywords: ["blocked"], ignoredPrefixes: ["#"], historyCount: 5, maxTextChars: 4000,
        rateLimitWindowSec: 60, rateLimitMax: 0,
      },
    },
    media: { transcribeAudio: true, readTextFiles: true, maxFileBytes: 1048576, textFileMaxChars: 8000 },
  }, null, 2) + "\n", "utf8");
  await writeFile(join(qqDir, "data", "config.json"), JSON.stringify({
    enabled: true, wsUrl: "ws://127.0.0.1:3001/", accessToken: "sl-test-token", selfId: "123456", account: "",
    reconnectMaxMs: 2000, requestTimeoutMs: 5000, heartbeatMs: 5000,
  }, null, 2) + "\n", "utf8");
  await writeFile(join(dataDir, "config", "config.json"), JSON.stringify({
    web: { host: "0.0.0.0", port: 9270, open_browser_on_start: false, lan_enabled: true, password },
    log: { level: "info", keep_days: 14, max_web_lines: 1000 },
    diagnostics: { enabled: false, directory: "" },
    providers: [{ id: "p-fake", name: "Fake", protocol: "openai-compatible", base_url: "http://127.0.0.1:19001/v1", enabled: true, api_key: "test-key", timeout_seconds: 20, proxy_url: "" }],
    models: [{ id: "m-fake", name: "fake-model", provider: "p-fake", model: "fake-model", type: "chat", enabled: true, parameters: {}, dimensions: null, context_window: null }],
    model_bindings: { chat: "m-fake", embedding: null, rerank: null, image: null, stt: null, tts: null },
    personas: {
      whale: { name: "鲸鲸", file: "memory/personas/whale.md", model: null, permission: "off" },
      work: { name: "工作", file: "memory/personas/work.md", model: null, permission: "off" },
    },
    channels: { web: { persona: "whale", permission: "full" } },
    memory: { root: "memory", history_enabled: true, diary_enabled: false, compression_trigger_percent: 80, compression_target_percent: 50, facts_max_lines: 100 },
    timezone: "Asia/Shanghai",
  }, null, 2) + "\n", "utf8");
  await mkdir(join(dataDir, "memory", "personas"), { recursive: true });
  await writeFile(join(dataDir, "memory", "personas", "whale.md"), "# 鲸鲸\n你是一个用于集成测试的助手，只回复用户要求的内容。\n", "utf8");
  await writeFile(join(dataDir, "memory", "personas", "work.md"), "# 工作\n你是第二人格工作助手，必须记住暗号：PERSONA-WORK-2026。\n", "utf8");
  await writeFile(join(dataDir, "e2e-server.mjs"), E2E_SERVER, "utf8");

  const port = await freePort();
  const volume = `${dataDir.replaceAll("\\", "/")}:/app`;
  const started = run("docker", [
    "run", "-d", "--name", container,
    "-p", `127.0.0.1:${port}:9270`,
    "-e", "WHALELIFE_WEB_HOST=0.0.0.0",
    "-e", "WHALELIFE_WEB_PORT=9270",
    "-e", `WHALELIFE_WEB_PASSWORD=${password}`,
    "-e", "WHALELIFE_RUN_AS=node",
    "-v", volume,
    "--security-opt", "no-new-privileges:true",
    image,
    "sh", "-c", "node /app/e2e-server.mjs >/tmp/e2e-server.log 2>&1 & exec node core/index.ts",
  ], { capture: true });
  if (started.status !== 0) {
    throw new Error(`启动 WhaleLife 容器失败：${(started.stderr || started.stdout || "").trim()}`);
  }

  const base = `http://127.0.0.1:${port}`;
  try {
    const cookie = await waitFor(async () => {
      const state = run("docker", ["inspect", "-f", "{{.State.Running}}", container], { capture: true });
      if ((state.stdout ?? "").trim() !== "true") throw new Error(`容器提前退出：\n${dockerLogs().slice(-3000)}`);
      const login = await fetch(base + "/api/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
      });
      if (!login.ok) return "";
      return login.headers.get("set-cookie")?.split(";")[0] ?? "";
    });
    const headers = { Cookie: cookie, "Content-Type": "application/json" };

    const hostStatus = await waitFor(async () => {
      const r = await fetch(base + "/api/status", { headers });
      if (!r.ok) return null;
      const body = await r.json();
      const parent = (body.plugins ?? []).find((item) => item.id === "channels-hub");
      const child = (body.plugins ?? []).find((item) => item.id === "channels-hub/qq");
      const omni = (body.plugins ?? []).find((item) => item.id === "omni");
      return parent && child && omni ? body : null;
    });
    const parentState = hostStatus.plugins.find((item) => item.id === "channels-hub");
    const childState = hostStatus.plugins.find((item) => item.id === "channels-hub/qq");
    const omniState = hostStatus.plugins.find((item) => item.id === "omni");
    if (parentState.status !== "active") throw new Error(`父插件未激活：${JSON.stringify(parentState)}`);
    if (childState.status !== "active") throw new Error(`QQ 子插件未激活：${JSON.stringify(childState)}`);
    if (omniState.status !== "active") throw new Error(`假 omni 插件未激活：${JSON.stringify(omniState)}`);

    const parentPage = await fetch(base + "/plugins/channels-hub/", { headers });
    if (parentPage.status !== 200) throw new Error(`父插件设置页返回 HTTP ${parentPage.status}`);
    const parentHtml = await parentPage.text();
    if (!parentHtml.includes("消息渠道中心") || !parentHtml.includes("主插件媒体处理")) throw new Error("父插件设置页内容异常");
    const childPage = await fetch(base + "/plugins/channels-hub/qq/", { headers });
    if (childPage.status !== 200) throw new Error(`QQ 设置页返回 HTTP ${childPage.status}`);
    const childHtml = await childPage.text();
    if (!childHtml.includes("QQ（OneBot 11）")) throw new Error("QQ 设置页内容异常");

    // Phase 1：文本过滤与文本回复
    const phase1 = await waitFor(async () => {
      const value = await readJsonFile(join(dataDir, "e2e-phase1.json"));
      return value?.error || value?.ok === false ? value : value;
    }, 60000);
    if (!phase1.ok) throw new Error(`Phase 1 端到端断言失败：${JSON.stringify(phase1, null, 2)}\n--- logs ---\n${dockerLogs().slice(-3000)}`);

    const parentApi = await waitFor(async () => {
      const r = await fetch(base + "/plugins/channels-hub/api/status", { method: "POST", headers, body: "{}" });
      if (!r.ok) return null;
      const body = await r.json();
      const adapter = (body.status?.adapters ?? []).find((item) => item.channel === "qq");
      return body.ok && adapter && adapter.state === "online" && body.status.stats.dispatched >= 1 ? body.status : null;
    }, 20000);
    const adapter = parentApi.adapters.find((item) => item.channel === "qq");
    if (!adapter || adapter.adapterId !== "hub-qq" || adapter.account !== "123456") throw new Error(`父插件总览里的适配器异常：${JSON.stringify(adapter)}`);
    if ((parentApi.stats.byReason.blocked_keyword ?? 0) < 1) throw new Error(`父插件未统计 blocked_keyword：${JSON.stringify(parentApi.stats)}`);
    if ((parentApi.stats.byReason.user_not_allowed ?? 0) < 1) throw new Error(`父插件未统计 user_not_allowed：${JSON.stringify(parentApi.stats)}`);

    const persistedParent = JSON.parse(await readFile(join(parentDir, "data", "config.json"), "utf8"));
    if (persistedParent.channels.qq.allowUsers[0] !== "200") throw new Error("父插件配置未落盘");
    const persistedQQ = JSON.parse(await readFile(join(qqDir, "data", "config.json"), "utf8"));
    if (persistedQQ.wsUrl !== "ws://127.0.0.1:3001/") throw new Error("QQ 子插件配置未落盘");

    // 子插件单账号扁平配置自动迁移为 accounts 列表（ID=旧 selfId 123456）
    const childStatusBefore = await fetch(base + "/plugins/channels-hub/qq/api/status", { method: "POST", headers, body: "{}" }).then((r) => r.json());
    const qqAccountBefore = (childStatusBefore?.status?.accounts ?? []).find((item) => item.id === "123456");
    if (!qqAccountBefore || qqAccountBefore.permission !== "off") throw new Error(`初始子插件账号/permission 异常：${JSON.stringify(childStatusBefore)}`);
    // 父插件页面保存策略后广播 policy-changed，子插件应重读 permission/persona 并重注册适配器
    // 同时把该账号人格从 active 固定为 work（第二人格），验证多人格路由
    const savePolicy = await fetch(base + "/plugins/channels-hub/api/config", {
      method: "POST", headers,
      body: JSON.stringify({ channels: { qq: { permission: "ask", ttsMode: "voice_only", persona: "work" } } }),
    });
    if (!savePolicy.ok) throw new Error(`父插件策略保存失败：HTTP ${savePolicy.status}`);
    const childStatusAfter = await waitFor(async () => {
      const r = await fetch(base + "/plugins/channels-hub/qq/api/status", { method: "POST", headers, body: "{}" });
      if (!r.ok) return null;
      const body = await r.json();
      const account = (body?.status?.accounts ?? []).find((item) => item.id === "123456");
      return account?.permission === "ask" && account?.persona === "work" && account?.registered === true ? account : null;
    }, 15000);
    if (childStatusAfter.permission !== "ask" || childStatusAfter.persona !== "work") throw new Error("子插件未随父插件策略变更刷新 permission/persona");
    const savedPolicy = JSON.parse(await readFile(join(parentDir, "data", "config.json"), "utf8"));
    if (savedPolicy.channels.qq.permission !== "ask" || savedPolicy.channels.qq.ttsMode !== "voice_only" || savedPolicy.channels.qq.persona !== "work" || savedPolicy.channels.qq.allowUsers[0] !== "200") {
      throw new Error("父插件策略保存未正确合并落盘");
    }
    // 通知容器内 e2e-server 进入媒体阶段
    await writeFile(join(dataDir, "policy-updated.flag"), "1\n", "utf8");

    const e2e = await waitFor(async () => readJsonFile(join(dataDir, "e2e-result.json")), 60000);
    if (!e2e.ok) throw new Error(`Phase 2 媒体/ASR/TTS 端到端断言失败：${JSON.stringify(e2e, null, 2)}\n--- logs ---\n${dockerLogs().slice(-4000)}`);

    const finalParentApi = await fetch(base + "/plugins/channels-hub/api/status", { method: "POST", headers, body: "{}" }).then((r) => r.json());
    const finalStatus = finalParentApi.status;
    if (finalStatus.stats.dispatched < 3) throw new Error(`最终父插件统计异常：${JSON.stringify(finalStatus.stats)}`);

    // 多账号落盘与重建：通过 QQ 子插件设置 API 保存为 v2 accounts 列表（主账号保持启用 + 第二个停用账号），验证重建后两账号并存
    const saveAccounts = await fetch(base + "/plugins/channels-hub/qq/api/settings", {
      method: "POST", headers,
      body: JSON.stringify({ accounts: [
        { id: "123456", enabled: true, wsUrl: "ws://127.0.0.1:3001/", accessToken: "sl-test-token", selfId: "123456" },
        { id: "qq-alt", enabled: false, wsUrl: "ws://127.0.0.1:3002/", accessToken: "alt-token", selfId: "654321" },
      ] }),
    });
    if (!saveAccounts.ok) throw new Error(`QQ 多账号保存失败：HTTP ${saveAccounts.status}`);
    const multiChild = await waitFor(async () => {
      const r = await fetch(base + "/plugins/channels-hub/qq/api/status", { method: "POST", headers, body: "{}" });
      if (!r.ok) return null;
      const body = await r.json();
      const list = body?.status?.accounts ?? [];
      const main = list.find((item) => item.id === "123456");
      const alt = list.find((item) => item.id === "qq-alt");
      return list.length === 2 && main?.state === "online" && alt?.state === "disabled" && main?.persona === "work" && main?.registered === true ? list : null;
    }, 20000);
    const multiParent = await waitFor(async () => {
      const r = await fetch(base + "/plugins/channels-hub/api/status", { method: "POST", headers, body: "{}" });
      if (!r.ok) return null;
      const body = await r.json();
      const list = body?.status?.adapters ?? [];
      const main = list.find((item) => item.channel === "qq" && item.account === "123456");
      const alt = list.find((item) => item.channel === "qq" && item.account === "qq-alt");
      return main?.state === "online" && alt?.state === "disabled" ? body.status : null;
    }, 20000);
    const persistedQQV2 = JSON.parse(await readFile(join(qqDir, "data", "config.json"), "utf8"));
    if (persistedQQV2.schemaVersion !== 2 || persistedQQV2.accounts?.length !== 2 || persistedQQV2.accounts[1].accessToken !== "alt-token") {
      throw new Error(`QQ 多账号配置未按 v2 落盘：${JSON.stringify(persistedQQV2)}`);
    }

    const logs = dockerLogs();
    const errors = logs.split(/\r?\n/).filter((line) => line.includes("[ERROR]"));
    if (errors.length) throw new Error(`容器日志出现 ERROR：\n${errors.slice(-10).join("\n")}`);

    console.log(JSON.stringify({
      ok: true,
      image,
      hostPort: port,
      parent: { id: "channels-hub", version: parentState.version, status: parentState.status },
      child: { id: "channels-hub/qq", version: childState.version, status: childState.status },
      optionalProvider: { id: "omni", status: omniState.status },
      adapter,
      phase1Stats: parentApi.stats,
      finalStats: finalStatus.stats,
      phase1: { filteredQuiet: phase1.filteredQuiet, modelRequests: phase1.modelRequests, sent: phase1.sent },
      phase2: {
        personaPromptShown: e2e.personaPromptShown,
        audioPromptShown: e2e.audioPromptShown, filePromptShown: e2e.filePromptShown,
        replies: e2e.replies, modelRequests: e2e.modelRequests,
      },
      multiAccount: {
        child: multiChild.map((item) => ({ id: item.id, state: item.state, persona: item.persona, registered: item.registered })),
        parentAdapters: multiParent.adapters.filter((item) => item.channel === "qq").map((item) => ({ account: item.account, state: item.state })),
      },
      checks: [
        "parent + qq child + fake omni plugins active", "parent/child settings pages", "parent service RPC from child",
        "adapter hub-qq registered and reported online", "OneBot connection + get_login_info",
        "parent blocked keyword and user_not_allowed filtering", "allowed text message reached fake model",
        "text reply sent back through adapter.send to OneBot",
        "legacy single-account QQ config migrated to accounts list (id=123456)",
        "parent policy-changed event refreshes child permission and fixed persona routing (active→work)",
        "second persona prompt (PERSONA-WORK-2026) used in model context",
        "two-phase collect/submit attachment flow for QQ audio and file",
        "parent ASR transcribes audio attachment into model context",
        "parent caches text file attachment and gives model only the cache path (no inline content)",
        "parent TTS synthesize + QQ record segment outbound (voice_only)",
        "multi-account v2 config rebuild: main account online + second disabled account reported to parent",
        "config persistence", "no ERROR logs",
      ],
    }, null, 2));
  } finally {
    run("docker", ["rm", "-f", container], { capture: true });
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exit(1);
});
