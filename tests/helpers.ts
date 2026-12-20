/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 测试替身：假时钟、假 socket、最小插件上下文、HTTP 请求/响应捕获。不触网。 */
import { DEFAULT_POLICY, sanitizePolicy } from "../src/config.ts";
import type { ChannelPolicy, ChannelId, HubApi } from "../shared/contract.ts";

export function fakeTimers(start = 0) {
  let clock = start;
  let nextId = 1;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      set(fn: () => void, ms: number) { const id = nextId++; jobs.set(id, { at: clock + ms, fn }); return id; },
      clear(handle: unknown) { jobs.delete(handle as number); },
    },
    now: () => clock,
    set(value: number) { clock = value; },
    advanceBy(ms: number) { clock += ms; },
    async advance(ms: number) {
      const target = clock + ms;
      for (const [id, job] of [...jobs.entries()].sort((a, b) => a[1].at - b[1].at)) {
        if (job.at > target) break;
        clock = job.at;
        jobs.delete(id);
        job.fn();
        await flush();
      }
      clock = target;
      await flush();
    },
    pending: () => jobs.size,
  };
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeSocket {
  sent: Array<string | Uint8Array> = [];
  closedWith: number | null = null;
  binaryType = "arraybuffer";
  url = "";
  #listeners = new Map<string, Array<(event: any) => void>>();
  send(data: string | Uint8Array) { this.sent.push(data); }
  close(code?: number) {
    if (this.closedWith !== null) return;
    this.closedWith = code ?? 1000;
    this.emit("close", { code: this.closedWith });
  }
  addEventListener(type: string, listener: (event: any) => void) {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }
  emit(type: string, event: any) { for (const listener of this.#listeners.get(type) ?? []) listener(event); }
  open() { this.emit("open", {}); }
  json(): any[] { return this.sent.filter((item): item is string => typeof item === "string").map((item) => JSON.parse(item)); }
  server(payload: unknown) { this.emit("message", { data: JSON.stringify(payload) }); }
  serverRaw(data: string) { this.emit("message", { data }); }
  serverBinary(bytes: Uint8Array) {
    const copy = bytes.slice();
    this.emit("message", { data: copy.buffer });
  }
  error() { this.emit("error", { message: "socket error" }); }
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function bytesResponse(bytes: Uint8Array, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(bytes as unknown as BodyInit, { status, headers });
}

/** 1×1 PNG（合法签名与 IHDR，足够通过魔数嗅探）。 */
export const PNG_1X1 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nOQAAAAASUVORK5CYII=",
  "base64",
));

export function policyFor(overrides: Partial<ChannelPolicy> = {}): ChannelPolicy {
  return sanitizePolicy({ ...DEFAULT_POLICY, ...overrides }, DEFAULT_POLICY);
}

export type FakeHub = HubApi & {
  policies: Map<ChannelId, ChannelPolicy>;
  /** 账号级覆盖：key = `${channel}\0${account}`。 */
  accountPolicies: Map<string, ChannelPolicy>;
  policyCalls: Array<{ channel: ChannelId; account?: string }>;
  removedAdapters: Array<{ channel: ChannelId; account: string }>;
  ingestCalls: any[];
  submitCalls: any[];
  outboundCalls: any[];
  reports: any[];
  revokeCalls: any[];
  channelSwitches: Array<{ channel: ChannelId; enabled: boolean }>;
  nextResults: any[];
  nextSubmitResults: any[];
  tickets: Map<string, any>;
  statusValue: any;
};

export function fakeHub(overrides: Partial<ChannelPolicy> = {}): FakeHub {
  const policies = new Map<ChannelId, ChannelPolicy>();
  const accountPolicies = new Map<string, ChannelPolicy>();
  const hub: any = {
    policies,
    accountPolicies,
    policyCalls: [],
    removedAdapters: [],
    ingestCalls: [],
    submitCalls: [],
    outboundCalls: [],
    reports: [],
    revokeCalls: [],
    channelSwitches: [],
    nextResults: [],
    nextSubmitResults: [],
    tickets: new Map<string, any>(),
    statusValue: {
      policies: {}, accountPolicies: {}, knownAccounts: { qq: [], qqofficial: [], kook: [], feishu: [], telegram: [], discord: [] },
      media: { transcribeAudio: true, readTextFiles: true, maxFileBytes: 1048576, textFileMaxChars: 8000, maxAttachments: 32, ticketTtlSec: 120, maxVideoBytes: 33554432, cacheRetentionDays: 7, cacheMaxFileBytes: 16777216 },
      adapters: [],
      stats: {
        total: 0, dispatched: 0, dropped: 0, byReason: {},
        media: { submitted: 0, attachments: 0, images: 0, audio: 0, transcribed: 0, asrFailed: 0, asrSkipped: 0, videos: 0, files: 0, textFiles: 0, dropped: 0, recalled: 0, cached: 0 },
        tts: { requested: 0, synthesized: 0, failed: 0, noService: 0 },
        image: { converted: 0, pages: 0, failed: 0 },
        reconnects: {},
        router: { candidates: 0, triggered: 0, muted: 0, mutedBy: {} },
      },
      recent: [],
    },
    async policy(channel: ChannelId, account?: string) {
      hub.policyCalls.push({ channel, ...(account !== undefined ? { account } : {}) });
      const key = channel + "\0" + (account ?? "");
      if (account !== undefined && accountPolicies.has(key)) return { ...accountPolicies.get(key)! };
      if (!policies.has(channel)) policies.set(channel, policyFor(overrides));
      return { ...policies.get(channel)! };
    },
    async setChannelEnabled(input: { channel: ChannelId; enabled: boolean }) {
      hub.channelSwitches.push({ ...input });
      const current = policies.get(input.channel) ?? policyFor(overrides);
      const next = { ...current, enabled: input.enabled };
      policies.set(input.channel, next);
      return { ...next };
    },
    async ingest(event: any) {
      hub.ingestCalls.push(event);
      if (hub.nextResults.length) return hub.nextResults.shift();
      if (event.hasMedia) {
        const ticket = "ticket-" + hub.ingestCalls.length;
        hub.tickets.set(ticket, event);
        return {
          action: "collect", channel: event.channel, account: event.account, ticket,
          limits: { image: 4 * 1024 * 1024, audio: 16 * 1024 * 1024, file: 1048576, video: 32 * 1024 * 1024, maxAttachments: 32 },
        };
      }
      const peer = (event.kind === "direct" ? "direct:" : "group:") + event.conversationId;
      return {
        action: "dispatch", channel: event.channel, account: event.account, kind: event.kind,
        peer, messageId: event.messageId, historyApplied: false,
        message: {
          peer,
          sender: event.senderId, messageId: event.messageId, text: event.text,
        },
      };
    },
    async submit(input: any) {
      hub.submitCalls.push(input);
      if (hub.nextSubmitResults.length) return hub.nextSubmitResults.shift();
      const event = hub.tickets.get(input.ticket) ?? {};
      const parts: string[] = [];
      if (event.text) parts.push(event.text);
      const images: any[] = [];
      for (const raw of Array.isArray(input.attachments) ? input.attachments : []) {
        if (!raw || typeof raw !== "object") continue;
        if (raw.kind === "image" && raw.data instanceof Uint8Array) images.push({ type: "image", mimeType: raw.mime === "image/jpeg" ? "image/jpeg" : raw.mime === "image/webp" ? "image/webp" : "image/png", data: raw.data });
        else if (raw.kind === "audio") parts.push(raw.data instanceof Uint8Array ? "【语音转写】已转写" : "[语音]");
        else if (raw.kind === "file") parts.push("[文件：" + (raw.filename || "文件") + "]");
        else if (raw.kind === "video") parts.push("[视频]");
        else if (raw.kind === "text" && raw.text) parts.push(String(raw.text));
      }
      const peer = (event.kind === "direct" ? "direct:" : "group:") + (event.conversationId ?? "");
      return {
        action: "dispatch", channel: event.channel, account: event.account, kind: event.kind ?? "direct",
        peer, messageId: event.messageId, historyApplied: false,
        ...(images.length ? { images } : {}),
        message: { peer, sender: event.senderId ?? "", messageId: event.messageId ?? "", text: parts.join("\n") },
      };
    },
    async prepareOutbound(input: any) {
      hub.outboundCalls.push(input);
      return { text: input.text };
    },
    async reportAdapter(report: any) { hub.reports.push(report); },
    async revoke(input: any) { hub.revokeCalls.push(input); return { clearedTickets: 0, removedHistory: 0 }; },
    async removeAdapter(input: any) {
      hub.removedAdapters.push({ channel: input.channel, account: input.account });
      hub.reports.push({ ...input, state: "removed" });
    },
    async status() { return hub.statusValue; },
  };
  return hub as FakeHub;
}

export function fakeContext(overrides: Record<string, any> = {}) {
  const controller = new AbortController();
  const pages: Array<{ path: string; handler: any; entry: any }> = [];
  const apis: Array<{ path: string; handler: any }> = [];
  const tools: any[] = [];
  const provided = new Map<string, any>();
  const emitted: Array<{ event: string; payload: any }> = [];
  const handlers = new Map<string, Array<(payload: any) => any>>();
  const savedConfig: Record<string, any> = {};
  const registeredAdapters: any[] = [];
  const handles: any[] = [];
  const cleanups: Array<() => any> = [];
  const logs: Array<{ level: string; message: string; detail?: unknown }> = [];
  const logger = {
    info(message: string, detail?: unknown) { logs.push({ level: "info", message, detail }); },
    warn(message: string, detail?: unknown) { logs.push({ level: "warn", message, detail }); },
    error(message: string, detail?: unknown) { logs.push({ level: "error", message, detail }); },
  };
  const sessionStore = { current: "s1", list: [{ id: "s1" }] as Array<{ id?: string }> };
  const ctx: any = {
    apiVersion: "1.0.0",
    logger,
    signal: controller.signal,
    sessions: {
      async current() { return sessionStore.current; },
      async list() { return sessionStore.list.slice(); },
    },
    config: {
      async read(file = "config.json") { return savedConfig[file] ?? {}; },
      async save(file: string, value: any) { savedConfig[file] = JSON.parse(JSON.stringify(value)); },
    },
    web: {
      page(path: string, handler: any, entry: any) { pages.push({ path, handler, entry }); return () => {}; },
      api(path: string, handler: any) { apis.push({ path, handler }); return () => {}; },
    },
    tools: {
      register(tool: any) { tools.push(tool); return () => {}; },
    },
    provide(name: string, value: any) { provided.set(name, value); },
    get(name: string) { return provided.get(name); },
    personas: { list: async () => [{ id: "whale", name: "鲸鲸" }, { id: "work", name: "工作人格" }] },
    on(event: string, handler: (payload: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    emit(event: string, payload: any) { emitted.push({ event, payload }); },
    effect<T>(fn: () => T): T {
      const result = fn();
      if (typeof result === "function") cleanups.push(result as any);
      return result;
    },
    channels: {
      supportsActivePersona: true as const,
      register(adapter: any) {
        registeredAdapters.push(adapter);
        const handle: any = {
          supportsImageInput: true as const,
          supportsSenderProfile: true as const,
          disposed: false,
          routes: new Map<string, string>(),
          bindCalls: [] as Array<{ peer: string; sessionId: string }>,
          rebindCalls: [] as Array<{ peer: string; expectedSessionId: string | null; sessionId?: string }>,
          contextCalls: [] as string[],
          receiveCalls: [] as any[],
          async bind(peer: string, sessionId: string) {
            handle.bindCalls.push({ peer, sessionId });
            if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("会话 ID 无效");
            const previous = handle.routes.get(peer);
            if (previous !== undefined) {
              if (previous === sessionId) return previous;
              throw new Error("bind 不支持迁移已绑定路由，请显式 rebind");
            }
            handle.routes.set(peer, sessionId);
            return sessionId;
          },
          async rebind(peer: string, options: any) {
            handle.rebindCalls.push({ peer, ...options });
            const previous = handle.routes.get(peer) ?? null;
            if (!options || options.expectedSessionId !== previous) throw new Error("渠道绑定已改变，预期的前一会话不匹配");
            const next = typeof options.sessionId === "string" && options.sessionId ? options.sessionId : "ch_rebind_" + handle.rebindCalls.length;
            handle.routes.set(peer, next);
            return next;
          },
          async context(peer: string) {
            handle.contextCalls.push(peer);
            const id = handle.routes.get(peer);
            if (!id) throw new Error("渠道尚未绑定会话");
            return { id, sessionId: id };
          },
          async receive(message: any, options?: any) {
            handle.receiveCalls.push({ message, options });
            // 模拟宿主首次 receive 自动建立渠道独立会话 ch_*；已绑定时沿用当前绑定。
            if (!handle.routes.has(message.peer)) handle.routes.set(message.peer, "ch_" + (handle.routes.size + 1));
            return { status: "sent", sessionId: handle.routes.get(message.peer), deliveryId: "d1" };
          },
          dispose() { handle.disposed = true; },
        };
        handles.push(handle);
        return handle;
      },
    },
    ...overrides,
  };
  return {
    ctx, controller, pages, apis, tools, provided, emitted, handlers, savedConfig,
    registeredAdapters, handles, cleanups, logs, logger, sessionStore,
    async fire(event: string, payload: any) {
      for (const handler of handlers.get(event) ?? []) await handler(payload);
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}

export async function callHandler(handler: any, options: { method?: string; body?: unknown; url?: string; signal?: AbortSignal } = {}) {
  const raw = options.body === undefined ? "" : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  let consumed = false;
  const req: any = {
    method: options.method ?? "POST",
    url: options.url ?? "/",
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() {
      if (consumed) return;
      consumed = true;
      if (raw) yield Buffer.from(raw, "utf8");
    },
  };
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, any>,
    body: "",
    writableEnded: false,
    writeHead(status: number, headers: Record<string, any> = {}) { this.statusCode = status; this.headers = headers; return this; },
    end(chunk: any = "") { this.body += chunk === undefined || chunk === null ? "" : String(chunk); this.writableEnded = true; return this; },
  };
  const controller = new AbortController();
  await handler(req, res, { signal: options.signal ?? controller.signal });
  let json: any = null;
  try { json = JSON.parse(res.body); } catch { /* HTML */ }
  return { status: res.statusCode, headers: res.headers, body: res.body, json };
}
