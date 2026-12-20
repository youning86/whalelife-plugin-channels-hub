/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 父插件统一设置页：渠道默认策略 + 账号级覆盖 + 人格路由 + 媒体/TTS 都在这里维护。 */
import {
  CHANNEL_IDS,
  CHANNEL_LABELS,
  type ChannelId,
  type ChannelPolicy,
  type HubStatus,
} from "../shared/contract.ts";
import { sanitizeAccountId } from "../shared/accounts.ts";
import type { BaseContext } from "../shared/context.ts";
import { sanitizeSettings } from "./config.ts";
import type { Hub } from "./hub.ts";

export const BASE = "/plugins/channels-hub/";

type PersonaOption = { id: string; name?: string };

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

async function listPersonas(ctx: BaseContext): Promise<PersonaOption[]> {
  if (!ctx.personas || typeof ctx.personas.list !== "function") return [];
  try {
    const rows = await ctx.personas.list();
    if (!Array.isArray(rows)) return [];
    const seen = new Set<string>();
    const out: PersonaOption[] = [];
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({ id: row.id, ...(typeof row.name === "string" && row.name ? { name: row.name } : {}) });
    }
    return out;
  } catch { return []; }
}

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "html,body{min-height:100%}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  ".layout{display:grid;grid-template-columns:232px minmax(0,1fr);align-items:stretch;min-height:100vh;margin:0;padding:0}",
  ".side-tabs{position:sticky;top:0;align-self:start;height:100vh;min-height:100vh;display:flex;flex-direction:column;gap:6px;padding:18px 10px;border:0;border-right:1px solid color-mix(in srgb,CanvasText 12%,transparent);border-radius:0;background:color-mix(in srgb,CanvasText 2%,Canvas);overflow-y:auto}",
  ".side-tab{display:flex;align-items:center;gap:12px;width:100%;padding:14px 14px;border:1px solid transparent;border-radius:9px;background:transparent;color:CanvasText;text-align:left;font:inherit;font-weight:500;cursor:pointer;margin:0}",
  ".side-tab:hover{background:color-mix(in srgb,CanvasText 6%,Canvas)}",
  ".side-tab:focus-visible{outline:2px solid #1f6feb;outline-offset:-2px}",
  ".side-tab[hidden]{display:none}",
  ".side-tab[aria-selected='true']{background:color-mix(in srgb,#5b5bd6 11%,Canvas);border-color:transparent;color:#1f6feb}",
  ".side-icon{width:20px;height:20px;flex:none;color:GrayText}",
  ".side-tab[aria-selected='true'] .side-icon{color:#1f6feb}",
  ".side-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}",
  ".side-title{display:flex;align-items:center;gap:7px;font-size:15px;font-weight:600;line-height:1.35}",
  ".side-sub{font-size:12px;line-height:1.35;color:GrayText;font-weight:400}",
  ".side-tab[aria-selected='true'] .side-sub{color:color-mix(in srgb,#1f6feb 78%,CanvasText)}",
  ".dot{width:7px;height:7px;border-radius:50%;background:#1a7f37;flex:none}",
  ".dot.off{background:GrayText;opacity:.7}",
  ".content{min-width:0;max-width:1080px;padding:24px 30px 72px}",
  ".page-head{margin:0 0 4px}",
  ".side-panel[hidden]{display:none}",
  ".panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:4px}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:15px;margin:0 0 8px}",
  ".subhead{margin:18px 0 8px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 16px}",
  "label{display:block;margin:10px 0 4px;font-weight:600}",
  "label.inline{display:flex;align-items:center;gap:6px;font-weight:500;margin:8px 0}",
  "input[type=text],input[type=password],input[type=number],select,textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "textarea{min-height:58px;font-family:ui-monospace,monospace;font-size:12px}",
  "input[type=checkbox]{width:16px;height:16px;flex:none}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  "table{width:100%;border-collapse:collapse;font-size:13px}",
  "th,td{text-align:left;padding:6px 8px;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);vertical-align:top}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}",
  ".hint{font-size:12px;color:GrayText;margin-top:2px}",
  "code{font-family:ui-monospace,monospace;font-size:12px}",
  "fieldset{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:10px;padding:4px 14px 12px;margin:12px 0;min-inline-size:0}",
  "legend{font-weight:700;padding:0 6px}",
  ".channel-card{padding:0}",
  ".channel-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin:0 0 8px}",
  ".channel-head h2{font-size:16px;margin:0}",
  ".tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid color-mix(in srgb,CanvasText 15%,transparent);margin:2px 0 12px}",
  ".tab{padding:7px 13px;border-radius:8px 8px 0 0;border:1px solid transparent;border-bottom:none;background:transparent;color:GrayText;font:inherit;cursor:pointer;margin-bottom:-1px}",
  ".tab:hover{background:color-mix(in srgb,CanvasText 6%,transparent);color:CanvasText}",
  ".tab.active{background:color-mix(in srgb,CanvasText 7%,Canvas);border-color:color-mix(in srgb,CanvasText 15%,transparent);color:CanvasText;font-weight:600}",
  ".tab-panel{display:none}",
  ".tab-panel.active{display:block}",
  ".acct-head{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin:6px 0 2px}",
  ".acct-head label.inline{margin:0}",
  ".savebar{position:sticky;bottom:10px;z-index:2;margin-top:16px;padding:10px 14px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;background:Canvas;box-shadow:0 4px 16px color-mix(in srgb,CanvasText 10%,transparent)}",
  "@media (max-width:760px){.layout{grid-template-columns:1fr;min-height:0}.side-tabs{position:static;height:auto;min-height:0;flex-direction:row;overflow-x:auto;border-right:0;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);padding:8px}.side-tab{width:auto;min-width:132px;padding:10px 12px;gap:8px}.side-sub{display:none}.content{padding:16px 14px 48px}}",
].join("");

const TEXT_LISTS: Array<{ key: keyof ChannelPolicy; label: string; hint: string; placeholder: string }> = [
  { key: "allowUsers", label: "用户白名单", hint: "每行一个平台用户 ID；留空表示不限制。管理员无视白名单。", placeholder: "例如 QQ 号 / Telegram 用户 ID / Discord 用户 ID / 飞书 open_id" },
  { key: "allowGroups", label: "群 / 频道白名单", hint: "每行一个群、频道或会话 ID；留空表示不限制。单聊不使用此名单。", placeholder: "例如 QQ 群号 / Telegram 群 chat id / Discord 频道 ID / 飞书 chat_id" },
  { key: "denyUsers", label: "用户黑名单", hint: "每行一个平台用户 ID；命中即直接丢弃，不管有没有 @ 机器人、是否为管理员，都不进历史、不下载附件、不调用模型。", placeholder: "每行一个用户 ID" },
  { key: "denyGroups", label: "群 / 频道黑名单", hint: "每行一个群或频道 ID；命中即直接丢弃，不管有没有 @ 机器人、是否为管理员，都不进历史、不下载附件、不调用模型。", placeholder: "每行一个群 / 频道 ID" },
  { key: "admins", label: "管理员", hint: "每行一个平台用户 ID；无视白名单与限频，权限档位仍由上方「权限」统一决定。注意：黑名单优先于管理员，命中黑名单仍会直接丢弃。", placeholder: "每行一个管理员用户 ID" },
  { key: "blockedKeywords", label: "屏蔽关键词", hint: "每行一个关键词，忽略大小写；命中后整条消息丢弃，不进历史、不进模型。", placeholder: "每行一个关键词" },
  { key: "ignoredPrefixes", label: "忽略前缀", hint: "每行一个前缀；正文以它开头时直接忽略（例如 # 或 !）。", placeholder: "每行一个前缀" },
];

function listText(value: unknown): string {
  return Array.isArray(value) ? value.join("\n") : "";
}

function personaSelectOptions(policy: ChannelPolicy, personas: PersonaOption[]): Array<[string, string]> {
  const options: Array<[string, string]> = [["active", "跟随当前 Web 人格（active）"]];
  let found = false;
  for (const item of personas) {
    if (item.id === "active") continue;
    if (item.id === policy.persona) found = true;
    options.push([item.id, item.name && item.name !== item.id ? item.name + "（" + item.id + "）" : item.id]);
  }
  if (policy.persona !== "active" && !found) options.push([policy.persona, policy.persona + "（当前配置，人格不存在）"]);
  return options;
}

function policyControls(
  idPrefix: string,
  namePrefix: string,
  policy: ChannelPolicy,
  personas: PersonaOption[],
): string {
  const id = (name: string) => idPrefix + "_" + name;
  const select = (name: string, value: string, options: Array<[string, string]>) =>
    "<select id=\"" + id(name) + "\" name=\"" + namePrefix + name + "\">" + options.map(([optionValue, label]) =>
      "<option value=\"" + escapeHtml(optionValue) + "\"" + (value === optionValue ? " selected" : "") + ">" + escapeHtml(label) + "</option>").join("") + "</select>";
  const checkbox = (name: string, checked: boolean, label: string) =>
    "<label class=\"inline\"><input id=\"" + id(name) + "\" name=\"" + namePrefix + name + "\" type=\"checkbox\"" +
    (checked ? " checked" : "") + "> " + label + "</label>";

  const listFields = TEXT_LISTS.map((item) =>
    "<label for=\"" + id(item.key) + "\">" + item.label + "</label><textarea id=\"" + id(item.key) + "\" name=\"" + namePrefix + item.key +
    "\" placeholder=\"" + escapeHtml(item.placeholder) + "\">" + escapeHtml(listText(policy[item.key])) + "</textarea>" +
    "<p class=\"hint\">" + escapeHtml(item.hint) + "</p>").join("");

  return [
    "<div class=\"grid\">",
    "<div>", checkbox("enabled", policy.enabled, "启用父插件放行策略"), "</div>",
    "<div><label for=\"", id("permission"), "\">权限档位</label>",
    select("permission", policy.permission, [["full", "完整（可直接使用工具）"], ["ask", "询问"], ["off", "关闭（只读）"]]),
    "<p class=\"hint\">直接传给宿主渠道适配器的 permission。当前宿主 M0 无审批流：ask 下需要审批的工具会失败，请按需选 full 或 off。</p></div>",
    "<div><label for=\"", id("persona"), "\">消息人格路由</label>",
    select("persona", policy.persona, personaSelectOptions(policy, personas)),
    "<p class=\"hint\">active 跟随宿主当前 Web 人格；也可固定到某个人格 ID。保存后子插件重注册适配器，用宿主原生渠道人格路由（固定人格会写 adapter.persona，active 用 personaMode）。</p></div>",
    "<div>", checkbox("followCurrentSession", policy.followCurrentSession, "跟随宿主当前会话（与 Web 共用会话）"),
    "<p class=\"hint\">开启后，本渠道/账号的每条新入站消息派发前，都会把该好友/群的渠道路由绑定或重绑到宿主「使用配置 → 当前会话」选中的会话；Web 切换会话只影响下一条新消息，已开始的回复留在原会话。关闭（默认）时每个 peer 保持独立的 <code>ch_*</code> 渠道会话。需要宿主支持 <code>sessions.current</code> 与渠道 <code>bind/rebind</code>。开启后群聊与私聊消息都会进入同一个当前会话；同一条消息正在处理时若当前会话已切换，新消息会被暂拒到该轮结束。</p></div>",
    "<div><label for=\"", id("ttsMode"), "\">语音回复（父插件 TTS）</label>",
    select("ttsMode", policy.ttsMode, [["auto", "自主选择（由 Agent 决定文字或语音，语音失败回退文字）"], ["off", "关闭（只发文本）"], ["voice_only", "只发语音（合成失败回退文本）"], ["voice_and_text", "语音 + 文本都发"]]),
    "<p class=\"hint\">「自主选择」时由 Agent 每轮用 <code>channels_hub_reply_mode</code> 工具决定本条发文字还是语音（未调用默认文字；语音合成失败自动回退文字）；其余选项固定出站方式。语音由「听说读写」omni（说）合成，未启用或合成失败时自动回退为文本（omni 已取代旧语音插件）。</p></div>",
    "<div><label for=\"", id("longReplyToImageThreshold"), "\">长回复转图片字数阈值（50–5000）</label><input id=\"", id("longReplyToImageThreshold"), "\" name=\"", namePrefix, "longReplyToImageThreshold\" type=\"number\" min=\"50\" max=\"5000\" step=\"1\" value=\"", String(policy.longReplyToImageThreshold), "\"><p class=\"hint\">Agent 回复字符数严格超过该值时渲染成图片发送，用于防止长文刷屏；渲染失败自动回退普通文本。</p></div>",
    "<div>", checkbox("longReplyToImage", policy.longReplyToImage, "启用超长回复转图片"),
    "<p class=\"hint\">开启后超过阈值的回复转为 PNG 图片（超长自动分页），且该条不再走 TTS 语音合成。</p></div>",
    "<div>", checkbox("longReplyToImageKeepText", policy.longReplyToImageKeepText, "转图片时同时发送文字版"),
    "<p class=\"hint\">关闭：只发图片；开启：图片与原文文字都发。</p></div>",
    "</div>",
    "<div class=\"row\">", checkbox("direct", policy.direct, "接收单聊"), checkbox("group", policy.group, "接收群聊 / 频道"),
    checkbox("groupRequireMention", policy.groupRequireMention, "群聊只理会 @ 机器人的消息"),
    checkbox("quoteOnMention", policy.quoteOnMention, "群聊被 @ 时引用原消息"), "</div>",
    "<p class=\"hint\">群聊未 @ 的消息只记入父插件的群历史环，不下载、不进模型；被 @ 时按下方条数把最近历史附在正文前。</p>",
    "<p class=\"hint\">「群聊被 @ 时引用原消息」勾选：有人明确 @ 机器人触发时，回复默认引用（@）那条原消息；取消：回复默认直接发送、不引用。无论是否勾选，Agent 调用 <code>channels_hub_quote_reply</code> 都可在本条显式要求引用；私聊、回复/称呼触发、未 @ 全量消息与主动插话始终默认不引用。</p>",
    "<div class=\"grid\">",
    "<div><label for=\"", id("groupSession"), "\">群聊会话归属</label>",
    select("groupSession", policy.groupSession, [["member", "每位成员独立会话"], ["group", "整群共用一个会话"]]), "</div>",
    "<div><label for=\"", id("historyCount"), "\">@ 时回溯历史条数（0–50）</label><input id=\"", id("historyCount"), "\" name=\"", namePrefix, "historyCount\" type=\"number\" min=\"0\" max=\"50\" value=\"", String(policy.historyCount), "\"></div>",
    "<div><label for=\"", id("maxTextChars"), "\">单条正文上限（100–15000）</label><input id=\"", id("maxTextChars"), "\" name=\"", namePrefix, "maxTextChars\" type=\"number\" min=\"100\" max=\"15000\" value=\"", String(policy.maxTextChars), "\"></div>",
    "<div><label for=\"", id("rateLimitWindowSec"), "\">限频窗口（秒，5–3600）</label><input id=\"", id("rateLimitWindowSec"), "\" name=\"", namePrefix, "rateLimitWindowSec\" type=\"number\" min=\"5\" max=\"3600\" value=\"", String(policy.rateLimitWindowSec), "\"></div>",
    "<div><label for=\"", id("rateLimitMax"), "\">窗口内最多触发轮数（0 不限频）</label><input id=\"", id("rateLimitMax"), "\" name=\"", namePrefix, "rateLimitMax\" type=\"number\" min=\"0\" max=\"1000\" value=\"", String(policy.rateLimitMax), "\"></div>",
    "<div><label for=\"", id("muteDefaultMinutes"), "\">暂时禁言默认时长（分钟，1–1440）</label><input id=\"", id("muteDefaultMinutes"), "\" name=\"", namePrefix, "muteDefaultMinutes\" type=\"number\" min=\"1\" max=\"1440\" step=\"1\" value=\"", String(policy.muteDefaultMinutes), "\"><p class=\"hint\">管理员在群里 @ 机器人明确要求闭嘴时，Agent 调用 <code>channels_hub_mute</code> 默认屏蔽本群该时长（默认 15 分钟）；工具参数 minutes 可临时指定 1–1440 分钟。禁言期间群消息不触发但仍记入群历史缓存，管理员明确 @ 机器人除外；到期自动恢复。</p></div>",
    "</div>",
    "<div class=\"grid\">",
    "<div><label for=\"", id("softBlacklistMentionLimit"), "\">软黑名单：每分钟 @ 机器人次数阈值（0 关闭，默认 3）</label><input id=\"", id("softBlacklistMentionLimit"), "\" name=\"", namePrefix, "softBlacklistMentionLimit\" type=\"number\" min=\"0\" max=\"100\" step=\"1\" value=\"", String(policy.softBlacklistMentionLimit), "\"><p class=\"hint\">同一渠道+机器人账号下，一个非管理员账号在任意群聊 60 秒内明确 @ 机器人次数<strong>严格超过</strong>该值（默认 3，即第 4 条）时自动加入软黑名单；黑名单/关键词等被过滤的 @ 消息不计入。</p></div>",
    "<div><label for=\"", id("softBlacklistMinutes"), "\">软黑名单时长（分钟，1–1440，默认 20）</label><input id=\"", id("softBlacklistMinutes"), "\" name=\"", namePrefix, "softBlacklistMinutes\" type=\"number\" min=\"1\" max=\"1440\" step=\"1\" value=\"", String(policy.softBlacklistMinutes), "\"><p class=\"hint\">加入软黑名单后持续该时长，到期自动解除。</p></div>",
    "<div><label for=\"", id("softBlacklistCooldownSec"), "\">软黑名单期间触发冷却（秒，5–3600，默认 60）</label><input id=\"", id("softBlacklistCooldownSec"), "\" name=\"", namePrefix, "softBlacklistCooldownSec\" type=\"number\" min=\"5\" max=\"3600\" step=\"1\" value=\"", String(policy.softBlacklistCooldownSec), "\"><p class=\"hint\">软黑名单期间该账号的未 @ 消息不触发主动插话；@ 消息每隔该冷却秒数最多触发一次，其余不触发但正常记入群历史缓存。期间该账号触发的回复一律不引用原消息（Agent 显式要求引用除外），其他账号不受影响。</p></div>",
    "</div>",
    "<div class=\"grid\">",
    "<div>", checkbox("activeInterjectEnabled", policy.activeInterjectEnabled, "启用主动插话 Router（默认关闭）"),
    "<p class=\"hint\">仅对群聊中未 @ 机器人的消息生效：先经过最少消息间隔、同群冷却、同发送者冷却，再按概率决定是否主动接话；未命中只记入群历史，不调用模型。</p></div>",
    "<div><label for=\"", id("activeInterjectChance"), "\">主动插话概率（1–100%）</label><input id=\"", id("activeInterjectChance"), "\" name=\"", namePrefix, "activeInterjectChance\" type=\"number\" min=\"1\" max=\"100\" step=\"1\" value=\"", String(policy.activeInterjectChance), "\"><p class=\"hint\">通过闸门后按该概率决定是否触发。</p></div>",
    "<div><label for=\"", id("activeInterjectMinMessages"), "\">最少未 @ 消息间隔（0–100）</label><input id=\"", id("activeInterjectMinMessages"), "\" name=\"", namePrefix, "activeInterjectMinMessages\" type=\"number\" min=\"0\" max=\"100\" step=\"1\" value=\"", String(policy.activeInterjectMinMessages), "\"><p class=\"hint\">两次主动插话之间至少先积累多少条未 @ 群消息。</p></div>",
    "<div><label for=\"", id("activeInterjectCooldownSec"), "\">同群冷却（秒，0–3600）</label><input id=\"", id("activeInterjectCooldownSec"), "\" name=\"", namePrefix, "activeInterjectCooldownSec\" type=\"number\" min=\"0\" max=\"3600\" step=\"1\" value=\"", String(policy.activeInterjectCooldownSec), "\"></div>",
    "<div><label for=\"", id("activeInterjectUserCooldownSec"), "\">同一发送者冷却（秒，0–3600）</label><input id=\"", id("activeInterjectUserCooldownSec"), "\" name=\"", namePrefix, "activeInterjectUserCooldownSec\" type=\"number\" min=\"0\" max=\"3600\" step=\"1\" value=\"", String(policy.activeInterjectUserCooldownSec), "\"></div>",
    "</div>",
    listFields,
  ].join("");
}

function channelCard(
  channel: ChannelId,
  accounts: string[],
  defaults: ChannelPolicy,
  overrides: Record<string, ChannelPolicy>,
  personas: PersonaOption[],
): string {
  const label = escapeHtml(CHANNEL_LABELS[channel]);
  const defaultTabId = "tab_" + channel + "_default";
  const tabs = [
    "<button type=\"button\" class=\"tab active\" role=\"tab\" aria-selected=\"true\" aria-controls=\"", defaultTabId,
    "\" id=\"tabbtn_", channel, "_default\" data-tab-target=\"", defaultTabId, "\">渠道默认策略</button>",
  ];
  const panels = [
    "<div class=\"tab-panel active\" id=\"", defaultTabId, "\" data-tab-panel=\"", channel, ":default\" role=\"tabpanel\">",
    policyControls(channel, channel + ".", defaults, personas),
    "</div>",
  ];
  accounts.forEach((account, index) => {
    const override = overrides[account];
    const policy = override ?? defaults;
    const idPrefix = "acct_" + channel + "_" + index;
    const panelId = "tab_" + channel + "_acct_" + index;
    tabs.push(
      "<button type=\"button\" class=\"tab\" role=\"tab\" aria-selected=\"false\" aria-controls=\"", panelId,
      "\" id=\"tabbtn_", channel, "_acct_", String(index), "\" data-tab-target=\"", panelId, "\">账号 ", escapeHtml(account), "</button>",
    );
    panels.push(
      "<div class=\"tab-panel\" id=\"", panelId, "\" data-tab-panel=\"", channel, ":account:", escapeHtml(account), "\" role=\"tabpanel\">",
      "<div class=\"acct-head\"><label class=\"inline\"><input id=\"", idPrefix, "_inherit\" type=\"checkbox\"", override ? "" : " checked",
      "> 继承渠道默认策略（不保存账号覆盖）</label><span class=\"hint\">账号 ID：<code>", escapeHtml(account), "</code></span></div>",
      policyControls(idPrefix, "accounts." + channel + "." + account + ".", policy, personas),
      "</div>",
    );
  });
  return [
    "<div class=\"channel-card\" data-channel=\"", channel, "\">",
    "<div class=\"channel-head\"><h2>", label, "</h2><span class=\"hint\">",
    accounts.length ? "渠道默认策略 + " + String(accounts.length) + " 个账号标签页" : "渠道默认策略（暂无已配置账号）",
    "</span></div>",
    "<div class=\"tabs\" role=\"tablist\" aria-label=\"", label, "策略\">", tabs.join(""), "</div>",
    panels.join(""),
    accounts.length ? "" : "<p class=\"hint\">还没有已知账号。在对应子插件设置页添加并保存账号后刷新本页，会自动出现该账号的标签页。</p>",
    "</div>",
  ].join("");
}

function adaptersRows(adapters: any): string {
  if (!Array.isArray(adapters) || !adapters.length) {
    return "<tr><td colspan=\"5\" class=\"muted\">还没有子插件上报适配器。请确认对应子插件已启用，并在它的设置页添加并保存账号。</td></tr>";
  }
  return adapters.map((adapter: any) =>
    "<tr><td>" + escapeHtml(CHANNEL_LABELS[adapter.channel as ChannelId] ?? adapter.channel) + "</td><td>" +
    escapeHtml(adapter.account) + "</td><td>" + escapeHtml(adapter.state) + "</td><td>" +
    escapeHtml(adapter.identity || "—") + "</td><td>" + escapeHtml(adapter.detail || "") + "</td></tr>").join("");
}

function recentRows(recent: any): string {
  if (!Array.isArray(recent) || !recent.length) return "<tr><td colspan=\"6\" class=\"muted\">还没有入站记录。</td></tr>";
  return recent.map((event: any) =>
    "<tr><td>" + escapeHtml(String(event.at ?? "").replace("T", " ").slice(0, 19)) + "</td><td>" +
    escapeHtml(CHANNEL_LABELS[event.channel as ChannelId] ?? event.channel) + "</td><td>" + escapeHtml(event.action) +
    (event.reason ? " / " + escapeHtml(event.reason) : "") + "</td><td>" + escapeHtml(event.peer ?? "—") + "</td><td>" +
    escapeHtml(event.sender ?? "—") + "</td><td>" + escapeHtml(event.preview ?? "") + "</td></tr>").join("");
}

function mediaSettings(media: Hub["settings"]["media"]): string {
  return [
    "<p class=\"hint\">子插件把文本、图片、音频、文件、视频等原始附件交给父插件，由父插件统一处理：图片校验后交宿主并把原图缓存路径交给模型；音频交 ASR 转文字；txt/md 等文本类文件只缓存原始文件并把路径交给模型按需读取；视频交给 omni 抽帧/转写。</p>",
    "<div class=\"row\">",
    "<label class=\"inline\"><input id=\"media_transcribeAudio\" name=\"media.transcribeAudio\" type=\"checkbox\"", media.transcribeAudio ? " checked" : "", "> 音频自动转文字（通过听说读写 omni）</label>",
    "<label class=\"inline\"><input id=\"media_readTextFiles\" name=\"media.readTextFiles\" type=\"checkbox\"", media.readTextFiles ? " checked" : "", "> 文本类文件只缓存原始文件并返回路径（由模型按需读取）</label>",
    "</div>",
    "<div class=\"grid\">",
    "<div><label for=\"media_maxFileBytes\">文件下载上限（字节，1 KiB–4 MiB）</label><input id=\"media_maxFileBytes\" name=\"media.maxFileBytes\" type=\"number\" min=\"1024\" max=\"4194304\" value=\"", String(media.maxFileBytes), "\"></div>",
    "<div><label for=\"media_maxAttachments\">单轮最大附件数（1–32）</label><input id=\"media_maxAttachments\" name=\"media.maxAttachments\" type=\"number\" min=\"1\" max=\"32\" value=\"", String(media.maxAttachments), "\"></div>",
    "<div><label for=\"media_ticketTtlSec\">媒体票据有效期（秒，10–600）</label><input id=\"media_ticketTtlSec\" name=\"media.ticketTtlSec\" type=\"number\" min=\"10\" max=\"600\" value=\"", String(media.ticketTtlSec), "\"><p class=\"hint\">子插件取附件超过该时间，submit 会按 expired 丢弃。</p></div>",
    "<div><label for=\"media_maxVideoBytes\">视频下载/处理上限（字节，64 KiB–64 MiB）</label><input id=\"media_maxVideoBytes\" name=\"media.maxVideoBytes\" type=\"number\" min=\"65536\" max=\"67108864\" value=\"", String(media.maxVideoBytes), "\"><p class=\"hint\">超过上限的视频只传元数据不下载；范围内视频交给「听说读写」抽帧/转写，失败则缓存原视频并返回路径。</p></div>",
    "<div><label for=\"media_cacheRetentionDays\">缓存保留天数（1–365，默认 7）</label><input id=\"media_cacheRetentionDays\" name=\"media.cacheRetentionDays\" type=\"number\" min=\"1\" max=\"365\" value=\"", String(media.cacheRetentionDays), "\"><p class=\"hint\">data/media/ 中缓存的照片、视频、语音、文件超过该天数后自动清理。</p></div>",
    "<div><label for=\"media_cacheMaxFileBytes\">单个缓存文件大小上限（字节，64 KiB–64 MiB，默认 16 MiB）</label><input id=\"media_cacheMaxFileBytes\" name=\"media.cacheMaxFileBytes\" type=\"number\" min=\"65536\" max=\"67108864\" value=\"", String(media.cacheMaxFileBytes), "\"><p class=\"hint\">大于上限的媒体直接不保存到缓存，只保留原消息占位。</p></div>",
    "</div>",
    "<p class=\"hint\">音频、非文本文件与视频优先交给「听说读写」omni 处理；txt/md 等文本类文件不展开正文，只把原始文件缓存到本插件 data/media/ 并把路径交给模型按需读取；未安装或调用失败时，原始文件同样缓存到 data/media/ 并在正文返回缓存路径与说明。超过单个缓存文件大小上限的媒体直接不保存。平台撤回事件会清理待提交票据与群历史条目。</p>",
  ].join("");
}

/** 总览页统计摘要（服务端首屏渲染与测试共用；页面脚本里有一份等价的前端拼装）。 */
export function statsDetailText(stats: HubStatus["stats"]): string {
  const parts: string[] = [];
  const reasons = Object.entries(stats?.byReason ?? {}).map(([key, count]) => key + ":" + count);
  if (reasons.length) parts.push("丢弃原因 " + reasons.join(" / "));
  const media = stats?.media;
  if (media) {
    parts.push("媒体 附件 " + media.attachments + " / 图片 " + media.images + " / 转写 " + media.transcribed + " / ASR失败 " + media.asrFailed + " / 过期 " + (stats.byReason?.expired ?? 0) + " / 撤回清理 " + media.recalled + " / 缓存 " + (media.cached ?? 0));
  }
  const tts = stats?.tts;
  if (tts) parts.push("TTS 请求 " + tts.requested + " / 成功 " + tts.synthesized + " / 失败 " + tts.failed + " / 无服务 " + tts.noService);
  const image = stats?.image;
  if (image) parts.push("转图片 " + image.converted + " 次 / " + image.pages + " 页 / 失败 " + image.failed);
  const reconnects = Object.values(stats?.reconnects ?? {}).reduce((sum, count) => sum + Number(count || 0), 0);
  const detail = parts.join(" · ");
  return detail ? detail + " · 重连 " + reconnects + " 次" : "重连 " + reconnects + " 次";
}

function scriptFor(status: HubStatus): string {
  const known: Record<string, string[]> = {};
  for (const channel of CHANNEL_IDS) {
    const list = new Set<string>(status.knownAccounts?.[channel] ?? []);
    for (const account of Object.keys(status.accountPolicies?.[channel] ?? {})) list.add(account);
    known[channel] = [...list].sort();
  }
  return [
    "const CHANNELS = " + JSON.stringify(CHANNEL_IDS) + ";",
    "const KNOWN_ACCOUNTS = " + JSON.stringify(known).replaceAll("<", "\\u003c") + ";",
    "const BASE = " + JSON.stringify(BASE) + ";",
    "const $ = (id) => document.getElementById(id);",
    "const esc = (value) => String(value == null ? '' : value).replace(/[&<>\"']/g, (ch) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[ch]));",
    "const lines = (value) => String(value || '').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);",
    "async function api(path, body) {",
    "  try {",
    "    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });",
    "    return await r.json();",
    "  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }",
    "}",
    "const LIST_FIELDS = 'allowUsers,allowGroups,denyUsers,denyGroups,admins,blockedKeywords,ignoredPrefixes';",
    "function collectPolicy(ip) {",
    "  const value = (name) => { const el = $(ip + '_' + name); return el ? el.value : ''; };",
    "  const checked = (name) => { const el = $(ip + '_' + name); return Boolean(el && el.checked); };",
    "  const num = (name) => Number(value(name));",
    "  const item = {",
    "    enabled: checked('enabled'), permission: value('permission'), persona: value('persona'), ttsMode: value('ttsMode'),",
    "    longReplyToImage: checked('longReplyToImage'), longReplyToImageThreshold: num('longReplyToImageThreshold'), longReplyToImageKeepText: checked('longReplyToImageKeepText'),",
    "    direct: checked('direct'), group: checked('group'), groupRequireMention: checked('groupRequireMention'), quoteOnMention: checked('quoteOnMention'), groupSession: value('groupSession'), followCurrentSession: checked('followCurrentSession'),",
    "    historyCount: num('historyCount'), maxTextChars: num('maxTextChars'),",
    "    rateLimitWindowSec: num('rateLimitWindowSec'), rateLimitMax: num('rateLimitMax'), muteDefaultMinutes: num('muteDefaultMinutes'),",
    "    softBlacklistMentionLimit: num('softBlacklistMentionLimit'), softBlacklistMinutes: num('softBlacklistMinutes'), softBlacklistCooldownSec: num('softBlacklistCooldownSec'),",
    "    activeInterjectEnabled: checked('activeInterjectEnabled'), activeInterjectChance: num('activeInterjectChance'),",
    "    activeInterjectMinMessages: num('activeInterjectMinMessages'), activeInterjectCooldownSec: num('activeInterjectCooldownSec'),",
    "    activeInterjectUserCooldownSec: num('activeInterjectUserCooldownSec')",
    "  };",
    "  for (const field of LIST_FIELDS.split(',')) item[field] = lines(value(field));",
    "  return item;",
    "}",
    "function collect() {",
    "  const channels = {};",
    "  const accounts = {};",
    "  for (const channel of CHANNELS) {",
    "    channels[channel] = collectPolicy(channel);",
    "    accounts[channel] = {};",
    "    const list = KNOWN_ACCOUNTS[channel] || [];",
    "    for (let i = 0; i < list.length; i++) {",
    "      const account = list[i];",
    "      const inherit = $('acct_' + channel + '_' + i + '_inherit');",
    "      if (inherit && inherit.checked) accounts[channel][account] = null;",
    "      else accounts[channel][account] = collectPolicy('acct_' + channel + '_' + i);",
    "    }",
    "  }",
    "  const media = {",
    "    transcribeAudio: Boolean($('media_transcribeAudio').checked),",
    "    readTextFiles: Boolean($('media_readTextFiles').checked),",
    "    maxFileBytes: Number($('media_maxFileBytes').value),",
    "    maxAttachments: Number($('media_maxAttachments').value),",
    "    ticketTtlSec: Number($('media_ticketTtlSec').value),",
    "    maxVideoBytes: Number($('media_maxVideoBytes').value),",
    "    cacheRetentionDays: Number($('media_cacheRetentionDays').value),",
    "    cacheMaxFileBytes: Number($('media_cacheMaxFileBytes').value)",
    "  };",
    "  return { channels, accounts, media };",
    "}",
    "function statsDetail(stats) {",
    "  stats = stats || {};",
    "  const parts = [];",
    "  const reasons = Object.entries(stats.byReason || {}).map(([k, v]) => k + ':' + v);",
    "  if (reasons.length) parts.push('丢弃原因 ' + reasons.join(' / '));",
    "  const media = stats.media;",
    "  if (media) parts.push('媒体 附件 ' + (media.attachments || 0) + ' / 图片 ' + (media.images || 0) + ' / 转写 ' + (media.transcribed || 0) + ' / ASR失败 ' + (media.asrFailed || 0) + ' / 过期 ' + ((stats.byReason && stats.byReason.expired) || 0) + ' / 撤回清理 ' + (media.recalled || 0) + ' / 缓存 ' + (media.cached || 0));",
    "  const tts = stats.tts;",
    "  if (tts) parts.push('TTS 请求 ' + (tts.requested || 0) + ' / 成功 ' + (tts.synthesized || 0) + ' / 失败 ' + (tts.failed || 0) + ' / 无服务 ' + (tts.noService || 0));",
    "  const image = stats.image;",
    "  if (image) parts.push('转图片 ' + (image.converted || 0) + ' 次 / ' + (image.pages || 0) + ' 页 / 失败 ' + (image.failed || 0));",
    "  const reconnects = Object.values(stats.reconnects || {}).reduce((sum, count) => sum + Number(count || 0), 0);",
    "  return (parts.length ? parts.join(' · ') + ' · ' : '') + '重连 ' + reconnects + ' 次';",
    "}",
    "function paintStatus(status) {",
    "  if (!status) return;",
    "  syncChannelTabs(status);",
    "  const stats = status.stats || {};",
    "  $('statsLine').textContent = '共 ' + (stats.total || 0) + ' 条 · 放行 ' + (stats.dispatched || 0) + ' 条 · 过滤 ' + (stats.dropped || 0) + ' 条 · 主动插话 ' + ((stats.router && stats.router.triggered) || 0) + ' 次';",
    "  const detailEl = $('statsDetail'); if (detailEl) detailEl.textContent = statsDetail(stats);",
    "  const adapters = Array.isArray(status.adapters) ? status.adapters : [];",
    "  $('adapters').innerHTML = adapters.length ? adapters.map((a) => '<tr><td>' + esc(a.channel) + '</td><td>' + esc(a.account) +",
    "    '</td><td>' + esc(a.state) + '</td><td>' + esc(a.identity || '—') + '</td><td>' + esc(a.detail || '') + '</td></tr>').join('')",
    "    : '<tr><td colspan=\"5\" class=\"muted\">还没有子插件上报适配器。</td></tr>';",
    "  const recent = Array.isArray(status.recent) ? status.recent : [];",
    "  $('recent').innerHTML = recent.length ? recent.map((e) => '<tr><td>' + esc(String(e.at || '').replace('T', ' ').slice(0, 19)) +",
    "    '</td><td>' + esc(e.channel) + '</td><td>' + esc(e.action + (e.reason ? ' / ' + e.reason : '')) + '</td><td>' + esc(e.peer || '—') +",
    "    '</td><td>' + esc(e.sender || '—') + '</td><td>' + esc(e.preview || '') + '</td></tr>').join('')",
    "    : '<tr><td colspan=\"6\" class=\"muted\">还没有入站记录。</td></tr>';",
    "}",
    "function activateTab(button) {",
    "  const card = button.closest('.channel-card');",
    "  if (!card) return;",
    "  for (const tab of card.querySelectorAll('.tab')) {",
    "    const on = tab === button;",
    "    tab.classList.toggle('active', on);",
    "    tab.setAttribute('aria-selected', on ? 'true' : 'false');",
    "  }",
    "  const target = button.getAttribute('data-tab-target');",
    "  for (const panel of card.querySelectorAll('.tab-panel')) panel.classList.toggle('active', panel.id === target);",
    "}",
    "document.addEventListener('click', (event) => {",
    "  const target = event.target;",
    "  const tab = target && target.closest ? target.closest('.tab') : null;",
    "  if (tab) activateTab(tab);",
    "});",
    "const sideTabs = Array.from(document.querySelectorAll('.side-tab'));",
    "const sidePanels = Array.from(document.querySelectorAll('.side-panel'));",
    "function visibleSideTabs() { return sideTabs.filter((tab) => !tab.hidden); }",
    "function activateSideTab(name, focus) {",
    "  for (const tab of sideTabs) {",
    "    const on = tab.getAttribute('data-side-tab') === name;",
    "    tab.setAttribute('aria-selected', on ? 'true' : 'false');",
    "    tab.tabIndex = on ? 0 : -1;",
    "    if (on && focus) tab.focus();",
    "  }",
    "  for (const panel of sidePanels) {",
    "    if (panel.getAttribute('data-side-panel') === name && !(sideTabs.find((tab) => tab.getAttribute('data-side-tab') === name) || {}).hidden) panel.removeAttribute('hidden');",
    "    else panel.setAttribute('hidden', '');",
    "  }",
    "}",
    "function syncChannelTabs(status) {",
    "  const policies = status && status.policies ? status.policies : {};",
    "  for (const channel of CHANNELS) {",
    "    const enabled = !(policies[channel] && policies[channel].enabled === false);",
    "    const tab = document.querySelector('.side-tab[data-side-tab=\"' + channel + '\"]');",
    "    const panel = document.querySelector('.side-panel[data-side-panel=\"' + channel + '\"]');",
    "    if (tab) {",
    "      if (!enabled && tab.getAttribute('aria-selected') === 'true') activateSideTab('overview', false);",
    "      tab.hidden = !enabled;",
    "    }",
    "    if (panel && !enabled) panel.setAttribute('hidden', '');",
    "  }",
    "}",
    "sideTabs.forEach((tab) => {",
    "  tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1;",
    "  tab.addEventListener('click', () => activateSideTab(tab.getAttribute('data-side-tab'), false));",
    "  tab.addEventListener('keydown', (event) => {",
    "    const list = visibleSideTabs();",
    "    const index = list.indexOf(tab);",
    "    if (index < 0) return;",
    "    let next = -1;",
    "    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % list.length;",
    "    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index - 1 + list.length) % list.length;",
    "    else if (event.key === 'Home') next = 0;",
    "    else if (event.key === 'End') next = list.length - 1;",
    "    if (next >= 0) { event.preventDefault(); activateSideTab(list[next].getAttribute('data-side-tab'), true); }",
    "  });",
    "});",
    "function syncSideDots() {",
    "  for (const channel of CHANNELS) {",
    "    const box = $(channel + '_enabled');",
    "    const dot = document.querySelector('[data-channel-dot=\"' + channel + '\"]');",
    "    if (box && dot) dot.classList.toggle('off', !box.checked);",
    "  }",
    "  const mediaDot = document.querySelector('[data-side-dot=\"media\"]');",
    "  if (mediaDot) {",
    "    const transcribe = $('media_transcribeAudio');",
    "    const readFiles = $('media_readTextFiles');",
    "    mediaDot.classList.toggle('off', !(transcribe && transcribe.checked) && !(readFiles && readFiles.checked));",
    "  }",
    "}",
    "for (const channel of CHANNELS) { const box = $(channel + '_enabled'); if (box) box.addEventListener('change', syncSideDots); }",
    "for (const id of ['media_transcribeAudio', 'media_readTextFiles']) { const box = $(id); if (box) box.addEventListener('change', syncSideDots); }",
    "syncSideDots();",
    "async function refresh() {",
    "  const result = await api('api/status', {});",
    "  if (result.ok) paintStatus(result.status);",
    "}",
    "$('form').addEventListener('submit', async (event) => {",
    "  event.preventDefault();",
    "  const button = $('save'); button.disabled = true;",
    "  $('saveResult').className = 'hint'; $('saveResult').textContent = '正在保存…';",
    "  const result = await api('api/config', collect());",
    "  if (!result.ok) { $('saveResult').className = 'hint bad'; $('saveResult').textContent = result.error || '保存失败'; button.disabled = false; return; }",
    "  paintStatus(result.status);",
    "  $('saveResult').className = 'hint ok'; $('saveResult').textContent = '已保存并通知各子插件。';",
    "  button.disabled = false;",
    "});",
    "$('refresh').addEventListener('click', refresh);",
    "setInterval(() => { if (!document.hidden) refresh(); }, 5000);",
  ].join("\n");
}

type SideTab = { key: "overview" | "media" | ChannelId; label: string; sub: string; icon: string };

const SIDE_TABS: SideTab[] = [
  {
    key: "overview", label: "概览", sub: "适配器 · 统计 · 最近入站",
    icon: "<rect x=\"3\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"14\" y=\"3\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1.5\"/><rect x=\"14\" y=\"14\" width=\"7\" height=\"7\" rx=\"1.5\"/>",
  },
  {
    key: "media", label: "媒体处理", sub: "图片 · 语音 · 文件 · 视频",
    icon: "<rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"2\"/><circle cx=\"8.5\" cy=\"10\" r=\"1.5\"/><path d=\"m21 16-5-5-4 4-2-2-4 4\"/>",
  },
  {
    key: "qq", label: "QQ", sub: "OneBot 11 · 策略与账号",
    icon: "<path d=\"M21 11.5a8.4 8.4 0 0 1-8.5 8.5H5l-2 2v-6.5a8.5 8.5 0 1 1 18-4.5Z\"/>",
  },
  {
    key: "qqofficial", label: "QQ 官方", sub: "官方机器人 · 策略与账号",
    icon: "<rect x=\"4\" y=\"6\" width=\"16\" height=\"12\" rx=\"3\"/><circle cx=\"9\" cy=\"12\" r=\"1\"/><circle cx=\"15\" cy=\"12\" r=\"1\"/><path d=\"M9 17h6\"/>",
  },
  {
    key: "kook", label: "KOOK", sub: "开黑啦 · 策略与账号",
    icon: "<path d=\"M5 9h14v8a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z\"/><path d=\"M4 7 8 4h8l4 3\"/><circle cx=\"9.5\" cy=\"13\" r=\"1\"/><circle cx=\"14.5\" cy=\"13\" r=\"1\"/>",
  },
  {
    key: "feishu", label: "飞书", sub: "开放平台 · 策略与账号",
    icon: "<path d=\"m12 3 9 5-9 5-9-5Z\"/><path d=\"m3 13 9 5 9-5\"/><path d=\"m3 17 9 5 9-5\"/>",
  },
  {
    key: "telegram", label: "Telegram", sub: "Bot API · 策略与账号",
    icon: "<path d=\"m21 3-9.5 18-2.5-7.5L2 11Z\"/><path d=\"M9 13.5 21 3\"/>",
  },
  {
    key: "discord", label: "Discord", sub: "Gateway · 策略与账号",
    icon: "<path d=\"M8 16c-2.5-1-3.5-3-3.5-6C5.7 8 8 7 8 7l1 2c2-.6 4-.6 6 0l1-2s2.3 1 3.5 3c0 3-1 5-3.5 6l-1-2c-1.5.7-3 .7-4 0Z\"/><circle cx=\"9\" cy=\"12\" r=\"1\"/><circle cx=\"15\" cy=\"12\" r=\"1\"/>",
  },
];

function html(hub: Hub, status: HubStatus, personas: PersonaOption[]): string {
  const adapters = adaptersRows(status.adapters);
  const recent = recentRows(status.recent);
  const known = (channel: ChannelId): string[] => {
    const set = new Set<string>(status.knownAccounts?.[channel] ?? []);
    for (const account of Object.keys(status.accountPolicies?.[channel] ?? {})) set.add(account);
    return [...set].sort();
  };
  const sideTabButtons = SIDE_TABS.map((tab, index) => {
    let dot = "<span class=\"dot\" aria-hidden=\"true\"></span>";
    if (tab.key === "media") {
      const off = !hub.settings.media.transcribeAudio && !hub.settings.media.readTextFiles;
      dot = "<span class=\"dot" + (off ? " off" : "") + "\" data-side-dot=\"media\" aria-hidden=\"true\"></span>";
    } else if (tab.key !== "overview") {
      const off = !hub.settings.channels[tab.key].enabled;
      dot = "<span class=\"dot" + (off ? " off" : "") + "\" data-channel-dot=\"" + tab.key + "\" aria-hidden=\"true\"></span>";
    }
    const channelHidden = tab.key !== "overview" && tab.key !== "media" && !hub.settings.channels[tab.key].enabled;
    const icon = "<svg class=\"side-icon\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">" + tab.icon + "</svg>";
    return [
      "<button type=\"button\" class=\"side-tab\" role=\"tab\" id=\"navtab_", tab.key, "\" data-side-tab=\"", tab.key,
      "\" aria-controls=\"panel_", tab.key, "\" aria-selected=\"", index === 0 ? "true" : "false", "\"",
      channelHidden ? " hidden" : "", ">",
      icon,
      "<span class=\"side-text\"><span class=\"side-title\">", dot, escapeHtml(tab.label), "</span><span class=\"side-sub\">", escapeHtml(tab.sub), "</span></span>",
      "</button>",
    ].join("");
  }).join("");
  const sidePanel = (key: string, title: string, body: string, active = false): string => [
    "<section id=\"panel_", key, "\" class=\"card side-panel\" data-side-panel=\"", key,
    "\" role=\"tabpanel\" aria-labelledby=\"navtab_", key, "\"", active ? "" : " hidden", ">",
    title ? "<div class=\"panel-head\"><h2>" + escapeHtml(title) + "</h2></div>" : "",
    body,
    "</section>",
  ].join("");
  const overviewBody = [
    "<div class=\"row\"><strong>适配器总览</strong><span class=\"muted\" id=\"statsLine\">共 ",
    String(status.stats.total), " 条 · 放行 ", String(status.stats.dispatched), " 条 · 过滤 ", String(status.stats.dropped), " 条 · 主动插话 ", String(status.stats.router?.triggered ?? 0), " 次</span>",
    "<button id=\"refresh\" type=\"button\">刷新状态</button></div>",
    "<p class=\"hint\" id=\"statsDetail\">", escapeHtml(statsDetailText(status.stats)), "</p>",
    "<table><thead><tr><th>渠道</th><th>账号</th><th>连接状态</th><th>身份</th><th>说明</th></tr></thead><tbody id=\"adapters\">",
    adapters, "</tbody></table>",
    "<h2 class=\"subhead\">最近入站记录</h2><table><thead><tr><th>时间</th><th>渠道</th><th>处理</th><th>peer</th><th>发送者</th><th>预览</th></tr></thead><tbody id=\"recent\">",
    recent, "</tbody></table>",
  ].join("");
  const channelPanels = CHANNEL_IDS.map((channel) => sidePanel(
    channel,
    "",
    channelCard(channel, known(channel), hub.settings.channels[channel], hub.settings.accounts[channel] ?? {}, personas),
  ));
  return [
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "<title>消息渠道中心</title><style>", STYLE, "</style></head><body>",
    "<form id=\"form\"><div class=\"layout\">",
    "<aside class=\"side-tabs\" role=\"tablist\" aria-label=\"消息渠道中心分类\" aria-orientation=\"vertical\">", sideTabButtons, "</aside>",
    "<div class=\"content\">",
    "<header class=\"page-head\"><h1>消息渠道中心</h1>",
    "<p class=\"muted\">父插件统一处理多账号路由、人格路由、去重、白名单/黑名单、群聊 @ 触发与历史回溯、关键词过滤、限频、权限档位与媒体/TTS；QQ（OneBot 11）、QQ 官方机器人、KOOK、飞书、Telegram、Discord 子插件只负责平台协议收发与原始内容归一化。</p></header>",
    sidePanel("overview", "概览", overviewBody, true),
    sidePanel("media", "主插件媒体处理（所有渠道共用）", mediaSettings(hub.settings.media)),
    ...channelPanels,
    "<div class=\"row savebar\"><button class=\"primary\" id=\"save\" type=\"submit\">保存全部策略</button><span id=\"saveResult\" class=\"hint\"></span></div>",
    "<p class=\"hint\">左侧竖排标签页在概览、媒体处理与六个渠道之间切换；每个渠道是一张卡片，用卡片顶部标签页在「渠道默认策略」与各已配置账号之间切换，新增/删除账号后刷新本页会自动增减账号标签页。保存后父插件会广播 <code>plugin:channels-hub:policy-changed</code>，各子插件重新读取 permission 与 persona 并在必要时重注册适配器。账号级覆盖优先于渠道默认策略；勾选「继承渠道默认策略」会删除覆盖。配置只保存在父插件自己的 <code>data/config.json</code>。</p>",
    "</div></div></form><script>", scriptFor(status), "</script></body></html>",
  ].join("");
}

function validatePersonas(settings: Hub["settings"], personas: PersonaOption[]): void {
  if (!personas.length) return;
  const known = new Set(personas.map((item) => item.id));
  const check = (policy: ChannelPolicy, label: string) => {
    if (policy.persona === "active") return;
    if (!known.has(policy.persona)) throw new Error(label + " 的人格不存在：" + policy.persona);
  };
  for (const channel of CHANNEL_IDS) {
    check(settings.channels[channel], CHANNEL_LABELS[channel] + " 渠道默认");
    for (const [account, policy] of Object.entries(settings.accounts[channel] ?? {})) {
      check(policy, CHANNEL_LABELS[channel] + " / " + account);
    }
  }
}

export function registerHubPage(ctx: BaseContext, hub: Hub): void {
  ctx.web.page(BASE, async (_req: any, res: any) => {
    const status = await hub.status();
    const personas = await listPersonas(ctx);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html(hub, status, personas));
  }, { title: "消息渠道中心", settings: true, navigation: true });

  ctx.web.api(BASE + "api/status", async (_req: any, res: any) => {
    try { json(res, 200, { ok: true, status: await hub.status() }); }
    catch (error: any) { json(res, 200, { ok: false, error: String(error?.message ?? error) }); }
  });

  ctx.web.api(BASE + "api/config", async (req: any, res: any) => {
    try {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("配置参数必须是 JSON 对象");
      const merged = mergePolicyInput(hub.settings, body);
      const sanitized = sanitizeSettings(merged);
      const personas = await listPersonas(ctx);
      validatePersonas(sanitized, personas);
      const settings = await hub.updateSettings(sanitized);
      json(res, 200, { ok: true, settings, status: await hub.status() });
    } catch (error: any) {
      json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });
}

/** 给自动化测试/页面测试导出：把页面提交对象合并进现有策略（不落盘）。 */
export function mergePolicyInput(current: Hub["settings"], body: any) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, any> : {};
  const incoming = source.channels && typeof source.channels === "object" && !Array.isArray(source.channels)
    ? source.channels as Record<string, any>
    : {};
  const channels: Record<string, any> = {};
  for (const channel of CHANNEL_IDS) {
    channels[channel] = { ...current.channels[channel], ...(incoming[channel] && typeof incoming[channel] === "object" ? incoming[channel] : {}) };
  }

  const accounts: Record<string, Record<string, any>> = {};
  for (const channel of CHANNEL_IDS) {
    const existing = current.accounts[channel];
    if (existing) {
      const copy: Record<string, any> = {};
      for (const [account, policy] of Object.entries(existing)) copy[account] = { ...policy };
      accounts[channel] = copy;
    }
  }
  const incomingAccounts = source.accounts && typeof source.accounts === "object" && !Array.isArray(source.accounts)
    ? source.accounts as Record<string, any>
    : {};
  for (const channel of CHANNEL_IDS) {
    const map = incomingAccounts[channel];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [rawAccount, patch] of Object.entries(map as Record<string, any>)) {
      const account = sanitizeAccountId(rawAccount);
      if (!account) throw new Error("账号 ID 无效：" + rawAccount);
      if (patch === null) {
        if (accounts[channel]) {
          delete accounts[channel][account];
          if (!Object.keys(accounts[channel]).length) delete accounts[channel];
        }
        continue;
      }
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) continue;
      const base = accounts[channel]?.[account] ?? channels[channel];
      accounts[channel] ??= {};
      accounts[channel][account] = { ...base, ...patch };
    }
  }

  const incomingMedia = source.media && typeof source.media === "object" && !Array.isArray(source.media) ? source.media as Record<string, any> : {};
  const media = { ...current.media, ...incomingMedia };
  return { schemaVersion: 1 as const, defaults: current.defaults, channels, accounts, media };
}
