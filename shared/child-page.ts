/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 子插件通用多账号设置页：每个账号一张卡片（账号 ID + 平台连接凭据），可添加/删除/测试；
 * 过滤、白名单、人格路由、权限、媒体/TTS 仍在父插件设置页统一管理。
 */
import { HUB_SERVICE, type ChannelId, type HubApi } from "./contract.ts";
import type { ChannelChildContext } from "./context.ts";

export type FieldSpec = {
  name: string;
  label: string;
  type: "text" | "password" | "number" | "checkbox" | "select";
  hint?: string;
  placeholder?: string;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  /** 密钥字段：页面不回显；留空提交表示保持原值。 */
  secret?: boolean;
};

export type ChildPageOptions = {
  ctx: ChannelChildContext;
  /** 完整插件路径前缀，必须形如 /plugins/channels-hub/qq/。 */
  base: string;
  /** 所属渠道 ID；提供后在页面标题下渲染渠道级即时启停开关。 */
  channel?: ChannelId;
  title: string;
  description: string;
  /** 每个账号卡片内的连接字段（不含 id；账号 ID 由通用页单独渲染）。 */
  fields: FieldSpec[];
  /** 当前账号列表（密钥字段用 "saved"/"" 标记是否已保存，不能返回真实密钥）。 */
  getAccounts(): Record<string, any>[];
  /** 保存页面提交的整个账号数组；由子插件合并旧密钥、校验并落盘、重建连接。 */
  saveAccounts(accounts: Record<string, any>[]): Promise<void>;
  /** 返回 { accounts: [...], events: [...] } 或兼容旧单账号 status。 */
  status(): any | Promise<any>;
  /** 测试某个已保存账号的连接（传账号 ID）。 */
  test?(id: string): Promise<{ ok: boolean; detail: string }>;
  extraHtml?: string;
};

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function json(res: any, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

async function readBody(req: any): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error("请求体过大");
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("请求体不是合法 JSON"); }
}

const STYLE = [
  ":root{color-scheme:light dark}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:860px;margin:0 auto;padding:22px 18px 64px}",
  "h1{font-size:20px;margin:0 0 4px}",
  ".channel-switch-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:2px 0 10px}",
  ".channel-switch{display:inline-flex;align-items:center;gap:7px;margin:0;font-weight:600;cursor:pointer}",
  "h2{font-size:15px;margin:0 0 8px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".account{border-style:solid;background:color-mix(in srgb,CanvasText 2%,Canvas)}",
  ".acct-head{display:flex;gap:8px;align-items:center;justify-content:space-between;margin-bottom:4px}",
  ".acct-head strong{font-size:14px}",
  ".row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
  "label{display:block;margin:12px 0 4px;font-weight:600}",
  "label.inline{display:flex;align-items:center;gap:6px;font-weight:500}",
  "input[type=text],input[type=password],input[type=number],select{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "input[type=checkbox]{width:16px;height:16px}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button.small{padding:4px 10px;font-size:12px}",
  "button:disabled{opacity:.5;cursor:default}",
  "table{width:100%;border-collapse:collapse;font-size:13px}",
  "th,td{text-align:left;padding:6px 8px;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);vertical-align:top}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}",
  ".hint{font-size:12px;color:GrayText;margin-top:2px}",
  "code{font-family:ui-monospace,monospace;font-size:12px}",
].join("");

function fieldHtml(field: FieldSpec, value: unknown): string {
  const name = "data-field=\"" + escapeHtml(field.name) + "\"";
  const hint = field.hint ? "<p class=\"hint\">" + escapeHtml(field.hint) + "</p>" : "";
  if (field.type === "checkbox") {
    return "<label class=\"inline\"><input " + name + " type=\"checkbox\"" + (value ? " checked" : "") + "> " + escapeHtml(field.label) + "</label>" + hint;
  }
  if (field.type === "select") {
    const options = (field.options ?? []).map((option) =>
      "<option value=\"" + escapeHtml(option.value) + "\"" + (String(value ?? "") === option.value ? " selected" : "") + ">" +
      escapeHtml(option.label) + "</option>").join("");
    return "<label>" + escapeHtml(field.label) + "</label><select " + name + ">" + options + "</select>" + hint;
  }
  const inputValue = field.secret ? "" : String(value ?? "");
  const placeholder = field.secret && value ? "已保存（留空保持不变）" : (field.placeholder ?? "");
  const numeric = field.type === "number"
    ? " min=\"" + (field.min ?? 0) + "\" max=\"" + (field.max ?? 100000) + "\" step=\"" + (field.step ?? 1) + "\""
    : "";
  return "<label>" + escapeHtml(field.label) + "</label><input " + name + " type=\"" + field.type + "\" value=\"" + escapeHtml(inputValue) +
    "\" placeholder=\"" + escapeHtml(placeholder) + "\"" + numeric + " autocomplete=\"off\">" + hint;
}

function defaultAccount(fields: FieldSpec[]): Record<string, any> {
  const out: Record<string, any> = { id: "" };
  for (const field of fields) {
    if (field.type === "checkbox") out[field.name] = field.name === "enabled";
    else if (field.type === "select") out[field.name] = field.options?.[0]?.value ?? "";
    else if (field.type === "number") out[field.name] = field.min ?? "";
    else out[field.name] = "";
  }
  return out;
}

function accountCardHtml(account: Record<string, any>, fields: FieldSpec[], withTest: boolean): string {
  return [
    "<div class=\"account card\" data-account>",
    "<div class=\"acct-head\"><strong data-title></strong><button class=\"small\" type=\"button\" data-remove>删除账号</button></div>",
    "<label>账号 ID（唯一标识，用于父插件账号策略/人格路由与宿主 account）</label>",
    "<input data-field=\"id\" type=\"text\" value=\"", escapeHtml(account?.id ?? ""), "\" placeholder=\"例如 qq-main / 123456 / telegram-a\" autocomplete=\"off\">",
    "<p class=\"hint\">1–64 字符，以字母或数字开头，仅可包含字母、数字、点、下划线和短横线；同一子插件内不能重复。修改 ID 等同新建账号，旧账号的密钥不会跟随迁移。</p>",
    ...fields.map((field) => fieldHtml(field, account?.[field.name])),
    "<div class=\"row\" style=\"margin-top:10px\">",
    withTest ? "<button class=\"small\" type=\"button\" data-test>测试已保存账号连接</button><span class=\"hint\" data-test-result></span>" : "",
    "</div></div>",
  ].join("");
}

function eventsRows(events: any): string {
  if (!Array.isArray(events) || !events.length) return "<tr><td colspan=\"5\" class=\"muted\">还没有事件。</td></tr>";
  return events.map((event: any) => "<tr><td>" + escapeHtml(String(event.at ?? "").replace("T", " ").slice(0, 19)) + "</td><td>" +
    escapeHtml(event.kind) + "</td><td>" + escapeHtml(event.who) + "</td><td>" + escapeHtml(event.text) +
    "</td><td>" + escapeHtml(event.detail ?? "") + "</td></tr>").join("");
}

function bindingText(binding: any): string {
  if (!binding || typeof binding !== "object" || !binding.state || binding.state === "off") return "";
  if (binding.state === "ready") return "（已绑定 " + esc(binding.sessionId || "") + "）";
  if (binding.state === "waiting") return "（等待下一条消息）";
  return "（" + esc(binding.error || binding.state) + "）";
}

function statusRows(accounts: any[]): string {
  if (!Array.isArray(accounts) || !accounts.length) return "<tr><td colspan=\"7\" class=\"muted\">还没有账号。点击下方「添加账号」并保存。</td></tr>";
  return accounts.map((account: any) => {
    const counts = account.counts ?? {};
    const meta = [
      account.permission ? "权限 " + esc(account.permission) : "",
      account.persona ? "人格 " + esc(account.persona) : "",
      account.registered ? "已注册适配器" : "未注册适配器",
      account.followCurrentSession ? "跟随当前会话" + bindingText(account.binding) : "",
    ].filter(Boolean).join(" · ");
    return "<tr><td><code>" + esc(account.id ?? "—") + "</code></td><td>" + esc(account.state || "未知") +
      "<div class=\"hint\">" + esc(account.detail || "") + "</div></td><td>" + esc(account.identity || "—") +
      "</td><td>" + meta + "</td><td>收到 " + Number(counts.received ?? 0) + " · 放行 " + Number(counts.dispatched ?? 0) +
      " · 过滤 " + Number(counts.dropped ?? 0) + " · 失败 " + Number(counts.failed ?? 0) +
      "</td><td>" + esc(account.lastError || "") + "</td><td><code>" + esc(account.adapterId || "—") + "</code></td></tr>";
  }).join("");
}

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch] ?? ch));
}

function normalizeStatus(status: any): { accounts: any[]; events: any[] } {
  if (!status || typeof status !== "object") return { accounts: [], events: [] };
  if (Array.isArray(status.accounts)) return { accounts: status.accounts, events: Array.isArray(status.events) ? status.events : [] };
  if (typeof status.state === "string") return { accounts: [{ ...status, id: status.id ?? "—" }], events: Array.isArray(status.events) ? status.events : [] };
  return { accounts: [], events: [] };
}

function scriptFor(options: ChildPageOptions): string {
  const spec = options.fields.map((field) => ({ name: field.name, type: field.type, secret: field.secret === true }));
  return [
    "const FIELDS = " + JSON.stringify(spec).replaceAll("<", "\\u003c") + ";",
    "const BASE = " + JSON.stringify(options.base) + ";",
    "const $ = (id) => document.getElementById(id);",
    "const esc = (value) => String(value == null ? '' : value).replace(/[&<>\"']/g, (ch) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[ch]));",
    "async function api(path, body) {",
    "  try {",
    "    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });",
    "    return await r.json();",
    "  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }",
    "}",
    "function eventsHtml(events) {",
    "  if (!Array.isArray(events) || !events.length) return '<tr><td colspan=\"5\" class=\"muted\">还没有事件。</td></tr>';",
    "  return events.map((event) => '<tr><td>' + esc(String(event.at || '').replace('T', ' ').slice(0, 19)) + '</td><td>' + esc(event.kind) +",
    "    '</td><td>' + esc(event.who) + '</td><td>' + esc(event.text) + '</td><td>' + esc(event.detail || '') + '</td></tr>').join('');",
    "}",
    "function bindingText(binding) {",
    "  if (!binding || typeof binding !== 'object' || !binding.state || binding.state === 'off') return '';",
    "  if (binding.state === 'ready') return '（已绑定 ' + esc(binding.sessionId || '') + '）';",
    "  if (binding.state === 'waiting') return '（等待下一条消息）';",
    "  return '（' + esc(binding.error || binding.state) + '）';",
    "}",
    "function statusRows(accounts) {",
    "  if (!Array.isArray(accounts) || !accounts.length) return '<tr><td colspan=\"7\" class=\"muted\">还没有账号。点击下方「添加账号」并保存。</td></tr>';",
    "  return accounts.map((account) => {",
    "    const counts = account.counts || {};",
    "    const meta = [account.permission ? '权限 ' + esc(account.permission) : '', account.persona ? '人格 ' + esc(account.persona) : '', account.registered ? '已注册适配器' : '未注册适配器', account.followCurrentSession ? '跟随当前会话' + bindingText(account.binding) : ''].filter(Boolean).join(' · ');",
    "    return '<tr><td><code>' + esc(account.id || '—') + '</code></td><td>' + esc(account.state || '未知') + '<div class=\"hint\">' + esc(account.detail || '') +",
    "      '</div></td><td>' + esc(account.identity || '—') + '</td><td>' + meta + '</td><td>收到 ' + Number(counts.received || 0) + ' · 放行 ' + Number(counts.dispatched || 0) +",
    "      ' · 过滤 ' + Number(counts.dropped || 0) + ' · 失败 ' + Number(counts.failed || 0) + '</td><td>' + esc(account.lastError || '') + '</td><td><code>' + esc(account.adapterId || '—') + '</code></td></tr>';",
    "  }).join('');",
    "}",
    "function paint(status) {",
    "  if (!status) return;",
    "  $('statusRows').innerHTML = statusRows(Array.isArray(status.accounts) ? status.accounts : []);",
    "  $('events').innerHTML = eventsHtml(Array.isArray(status.events) ? status.events : []);",
    "}",
    "async function refresh() {",
    "  const result = await api('api/status', {});",
    "  if (result.ok) paint(result.status); else $('actionResult').textContent = result.error || '刷新失败';",
    "}",
    "function renumber() {",
    "  const cards = Array.from(document.querySelectorAll('#accounts [data-account]'));",
    "  cards.forEach((card, index) => { const title = card.querySelector('[data-title]'); if (title) title.textContent = '账号 ' + (index + 1); });",
    "}",
    "$('add').addEventListener('click', () => {",
    "  const template = $('account-template');",
    "  const node = template.content.firstElementChild.cloneNode(true);",
    "  $('accounts').appendChild(node);",
    "  renumber();",
    "});",
    "$('accounts').addEventListener('click', async (event) => {",
    "  const remove = event.target.closest('[data-remove]');",
    "  if (remove) { const card = remove.closest('[data-account]'); if (card) card.remove(); renumber(); return; }",
    "  const testButton = event.target.closest('[data-test]');",
    "  if (!testButton) return;",
    "  const card = testButton.closest('[data-account]'); if (!card) return;",
    "  const resultEl = card.querySelector('[data-test-result]');",
    "  const idEl = card.querySelector('[data-field=\"id\"]'); const id = idEl ? String(idEl.value || '').trim() : '';",
    "  if (!id) { if (resultEl) { resultEl.className = 'hint bad'; resultEl.textContent = '请先填写并保存账号 ID'; } return; }",
    "  testButton.disabled = true; if (resultEl) { resultEl.className = 'hint'; resultEl.textContent = '正在测试已保存配置…'; }",
    "  const result = await api('api/test', { id });",
    "  if (resultEl) { resultEl.className = 'hint ' + (result.ok ? 'ok' : 'bad'); resultEl.textContent = result.detail || (result.ok ? '连接成功' : '连接失败'); }",
    "  testButton.disabled = false;",
    "});",
    "function collectCard(card) {",
    "  const idEl = card.querySelector('[data-field=\"id\"]');",
    "  const id = idEl ? String(idEl.value || '').trim() : '';",
    "  const item = {};",
    "  for (const field of FIELDS) {",
    "    const el = card.querySelector('[data-field=\"' + field.name + '\"]'); if (!el) continue;",
    "    if (field.type === 'checkbox') item[field.name] = Boolean(el.checked);",
    "    else if (field.type === 'number') { if (el.value !== '') item[field.name] = Number(el.value); }",
    "    else { if (field.secret && el.value === '') continue; item[field.name] = el.value; }",
    "  }",
    "  return { id, item };",
    "}",
    "$('form').addEventListener('submit', async (event) => {",
    "  event.preventDefault();",
    "  const cards = Array.from(document.querySelectorAll('#accounts [data-account]'));",
    "  const accounts = [];",
    "  for (const card of cards) {",
    "    const collected = collectCard(card);",
    "    if (!collected.id) { $('saveResult').className = 'hint bad'; $('saveResult').textContent = '每个账号都必须填写账号 ID。'; return; }",
    "    accounts.push({ id: collected.id, ...collected.item });",
    "  }",
    "  const button = $('save'); button.disabled = true;",
    "  $('saveResult').className = 'hint'; $('saveResult').textContent = '正在保存并应用…';",
    "  const result = await api('api/settings', { accounts });",
    "  if (!result.ok) { $('saveResult').className = 'hint bad'; $('saveResult').textContent = result.error || '保存失败'; button.disabled = false; return; }",
    "  paint(result.status);",
    "  $('saveResult').className = 'hint ok'; $('saveResult').textContent = '已保存并应用。';",
    "  button.disabled = false;",
    "  setTimeout(() => location.reload(), 700);",
    "});",
    "$('refresh').addEventListener('click', refresh);",
    "const channelEnabledBox = $('channelEnabled');",
    "if (channelEnabledBox) {",
    "  channelEnabledBox.addEventListener('change', async () => {",
    "    const next = channelEnabledBox.checked;",
    "    const stateEl = $('channelEnabledState');",
    "    channelEnabledBox.disabled = true;",
    "    if (stateEl) { stateEl.className = 'hint'; stateEl.textContent = '正在' + (next ? '启用' : '禁用') + '渠道…'; }",
    "    const result = await api('api/channel-enabled', { enabled: next });",
    "    if (!result.ok) {",
    "      channelEnabledBox.checked = !next;",
    "      if (stateEl) { stateEl.className = 'hint bad'; stateEl.textContent = result.error || '操作失败'; }",
    "    } else if (stateEl) {",
    "      stateEl.className = 'hint ok';",
    "      stateEl.textContent = (result.enabled ? '已启用' : '已禁用') + ' · 即时生效';",
    "    }",
    "    channelEnabledBox.disabled = false;",
    "  });",
    "}",
    "setInterval(() => { if (!document.hidden) refresh(); }, 5000);",
  ].join("\n");
}

function html(options: ChildPageOptions, accounts: Record<string, any>[], status: { accounts: any[]; events: any[] }, channelEnabled: boolean | null): string {
  const templates = accounts.length
    ? accounts.map((account) => accountCardHtml(account, options.fields, Boolean(options.test))).join("")
    : "";
  const defaultCard = accountCardHtml(defaultAccount(options.fields), options.fields, Boolean(options.test));
  const channelSwitch = channelEnabled === null ? "" : [
    "<div class=\"channel-switch-row\"><label class=\"channel-switch\"><input id=\"channelEnabled\" type=\"checkbox\"",
    channelEnabled ? " checked" : "", "> <span>启用此渠道</span></label><span id=\"channelEnabledState\" class=\"hint ",
    channelEnabled ? "ok" : "", "\">", channelEnabled ? "已启用" : "已禁用", " · 即时生效</span></div>",
  ].join("");
  return [
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>", escapeHtml(options.title), "</title><style>", STYLE, "</style></head><body><main>",
    "<h1>", escapeHtml(options.title), "</h1>",
    channelSwitch,
    "<p class=\"muted\">", escapeHtml(options.description), "</p>",
    "<p class=\"hint\">本页支持多个账号：每个账号有独立唯一的账号 ID、凭据、连接与状态。消息过滤、白名单、管理员、群聊 @ 规则、限频、历史回溯、人格路由、权限与媒体/TTS 统一在父插件「消息渠道中心」设置页配置，并可按账号覆盖</p>",
    "<section class=\"card\"><div class=\"row\"><strong>账号状态</strong><button id=\"refresh\" type=\"button\">刷新状态</button><span class=\"hint\" id=\"actionResult\"></span></div>",
    "<table><thead><tr><th>账号</th><th>状态</th><th>身份</th><th>权限 / 人格 / 适配器</th><th>收发计数</th><th>最近错误</th><th>适配器 ID</th></tr></thead>",
    "<tbody id=\"statusRows\">", statusRows(status.accounts), "</tbody></table></section>",
    "<form id=\"form\">",
    "<div id=\"accounts\">", templates, "</div>",
    "<div class=\"row\" style=\"margin:12px 0\"><button id=\"add\" type=\"button\">＋ 添加账号</button></div>",
    "<div class=\"row\"><button class=\"primary\" id=\"save\" type=\"submit\">保存全部账号并应用</button><span id=\"saveResult\" class=\"hint\"></span></div>",
    "</form>",
    options.extraHtml ?? "",
    "<section class=\"card\"><h2>最近事件</h2><table><thead><tr><th>时间</th><th>类型</th><th>来源</th><th>内容</th><th>说明</th></tr></thead>",
    "<tbody id=\"events\">", eventsRows(status.events), "</tbody></table></section>",
    "<template id=\"account-template\">", defaultCard, "</template>",
    "</main><script>", scriptFor(options), "</script></body></html>",
  ].join("");
}

export function registerChildPage(options: ChildPageOptions): void {
  const { ctx, base } = options;
  const safeStatus = async () => {
    try { return normalizeStatus(await options.status()); }
    catch (error: any) { return { accounts: [], events: [], error: String(error?.message ?? error) }; }
  };

  ctx.web.page(base, async (_req: any, res: any) => {
    let accounts: Record<string, any>[] = [];
    try { accounts = options.getAccounts(); } catch { accounts = []; }
    const status = await safeStatus();
    let channelEnabled: boolean | null = null;
    if (options.channel) {
      try {
        const hub = ctx.get<HubApi>(HUB_SERVICE);
        if (hub && typeof hub.policy === "function" && typeof hub.setChannelEnabled === "function") {
          const policy = await hub.policy(options.channel);
          if (policy && typeof policy === "object") channelEnabled = policy.enabled !== false;
        }
      } catch { channelEnabled = null; }
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html(options, accounts, status, channelEnabled));
  }, { title: options.title, settings: true });

  if (options.channel) {
    const channel = options.channel;
    ctx.web.api(base + "api/channel-enabled", async (req: any, res: any) => {
      try {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean") {
          throw new Error("enabled 必须是布尔值");
        }
        const hub = ctx.get<HubApi>(HUB_SERVICE);
        if (!hub || typeof hub.setChannelEnabled !== "function") throw new Error("父插件缺少 setChannelEnabled，请先更新消息渠道中心父插件");
        const policy = await hub.setChannelEnabled({ channel, enabled: body.enabled });
        json(res, 200, { ok: true, enabled: policy?.enabled !== false });
      } catch (error: any) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) });
      }
    });
  }

  ctx.web.api(base + "api/status", async (_req: any, res: any) => {
    json(res, 200, { ok: true, status: await safeStatus() });
  });

  ctx.web.api(base + "api/settings", async (req: any, res: any) => {
    try {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("设置参数必须是 JSON 对象");
      if (!Array.isArray(body.accounts)) throw new Error("设置参数缺少 accounts 数组");
      await options.saveAccounts(body.accounts);
      json(res, 200, { ok: true, status: await safeStatus() });
    } catch (error: any) {
      json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  if (options.test) {
    ctx.web.api(base + "api/test", async (req: any, res: any) => {
      try {
        const body = await readBody(req);
        const id = typeof body?.id === "string" ? body.id.trim() : "";
        if (!id) throw new Error("缺少账号 ID");
        const result = await options.test!(id);
        json(res, 200, { ok: Boolean(result?.ok), detail: String(result?.detail ?? "") });
      } catch (error: any) {
        json(res, 200, { ok: false, detail: String(error?.message ?? error) });
      }
    });
  }
}
