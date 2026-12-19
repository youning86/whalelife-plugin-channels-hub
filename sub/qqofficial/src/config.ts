/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** QQ 官方机器人子插件账号配置：每个账号独立的 AppID / AppSecret 与开放平台连接参数。 */
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../../../shared/accounts.ts";

export type Settings = {
  enabled: boolean;
  appId: string;
  appSecret: string;
  /** 生产环境 API 地址；官方默认 https://api.sgroup.qq.com。 */
  apiBase: string;
  /** 获取 App Access Token 的地址；官方默认 https://bots.qq.com/app/getAppAccessToken。 */
  tokenUrl: string;
  /** 沙箱环境：仅当 apiBase 仍为默认官方地址时切换到 sandbox.api.sgroup.qq.com。 */
  sandbox: boolean;
  /** 订阅群聊与消息列表单聊事件（GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE / C2C_MESSAGE_CREATE）。 */
  groupC2C: boolean;
  /** 订阅频道私信事件（DIRECT_MESSAGE_CREATE）。 */
  guildDirect: boolean;
  requestTimeoutMs: number;
};

export type Account = Settings & { id: string };
export type AccountsConfig = { schemaVersion: 2; accounts: Account[] };

export const CONFIG_FILE = "config.json";
export const SANDBOX_API_BASE = "https://sandbox.api.sgroup.qq.com";

export const DEFAULTS: Settings = {
  enabled: true,
  appId: "",
  appSecret: "",
  apiBase: "https://api.sgroup.qq.com",
  tokenUrl: "https://bots.qq.com/app/getAppAccessToken",
  sandbox: false,
  groupC2C: true,
  guildDirect: true,
  requestTimeoutMs: 15000,
};

const LEGACY_KEYS = ["enabled", "appId", "appSecret", "apiBase", "tokenUrl", "sandbox", "groupC2C", "guildDirect", "account", "requestTimeoutMs"];

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, fallback: string, max = 500): string {
  return typeof value === "string" ? value.slice(0, max) : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function whole(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeUrl(value: string, fallback: string): string {
  const raw = value.trim().replace(/\/+$/, "");
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash) return raw;
  } catch { /* 回退默认 */ }
  return fallback === "" ? "" : fallback;
}

function normalizeBase(value: string): string {
  return normalizeUrl(value, DEFAULTS.apiBase);
}

function normalizeTokenUrl(value: string): string {
  return normalizeUrl(value, DEFAULTS.tokenUrl);
}

export function sanitize(raw: unknown): Settings {
  const source = objectOf(raw);
  return {
    enabled: flag(source.enabled, DEFAULTS.enabled),
    appId: text(source.appId, DEFAULTS.appId, 120).trim(),
    appSecret: text(source.appSecret, DEFAULTS.appSecret, 300).trim(),
    apiBase: normalizeBase(text(source.apiBase, DEFAULTS.apiBase)),
    tokenUrl: normalizeTokenUrl(text(source.tokenUrl, DEFAULTS.tokenUrl)),
    sandbox: flag(source.sandbox, DEFAULTS.sandbox),
    groupC2C: flag(source.groupC2C, DEFAULTS.groupC2C),
    guildDirect: flag(source.guildDirect, DEFAULTS.guildDirect),
    requestTimeoutMs: whole(source.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 2000, 60000),
  };
}

export function apiBaseFor(settings: Pick<Settings, "apiBase" | "sandbox">): string {
  if (settings.sandbox && settings.apiBase.trim().replace(/\/+$/, "") === DEFAULTS.apiBase) return SANDBOX_API_BASE;
  return settings.apiBase.trim().replace(/\/+$/, "");
}

function sanitizeAccount(raw: unknown): Account | null {
  const source = objectOf(raw);
  const id = sanitizeAccountId(source.id);
  if (!id) return null;
  return { id, ...sanitize(source) };
}

function normalizeList(list: unknown[]): Account[] {
  const seen = new Set<string>();
  const out: Account[] = [];
  for (const item of list) {
    const account = sanitizeAccount(item);
    if (!account || seen.has(account.id)) continue;
    seen.add(account.id);
    out.push(account);
    if (out.length >= MAX_ACCOUNTS_PER_CHANNEL) break;
  }
  return out;
}

export function parseConfig(raw: unknown): AccountsConfig {
  const source = objectOf(raw);
  if (Array.isArray(source.accounts)) return { schemaVersion: 2, accounts: normalizeList(source.accounts) };
  if (LEGACY_KEYS.some((key) => Object.hasOwn(source, key))) {
    const id = sanitizeAccountId(source.account) || "default";
    return { schemaVersion: 2, accounts: [{ id, ...sanitize(source) }] };
  }
  return { schemaVersion: 2, accounts: [] };
}

export function mergeAccounts(current: Account[], incoming: unknown): Account[] {
  if (!Array.isArray(incoming)) throw new Error("accounts 必须是数组");
  if (incoming.length > MAX_ACCOUNTS_PER_CHANNEL) throw new Error("每个渠道最多支持 " + MAX_ACCOUNTS_PER_CHANNEL + " 个账号");
  const currentById = new Map(current.map((account) => [account.id, account]));
  const seen = new Set<string>();
  const out: Account[] = [];
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("账号配置必须是对象");
    const patch = { ...(raw as Record<string, unknown>) };
    const id = sanitizeAccountId(patch.id);
    if (!id) throw new Error("账号 ID 无效：需以字母或数字开头，仅含字母、数字、点、下划线、短横线，最长 64 字符");
    if (seen.has(id)) throw new Error("账号 ID 重复：" + id);
    seen.add(id);
    if (typeof patch.appSecret !== "string" || !patch.appSecret.trim()) delete patch.appSecret;
    const previous = currentById.get(id);
    const merged = { ...(previous ? { ...previous } : {}), ...patch, ...(previous && !("appSecret" in patch) ? { appSecret: previous.appSecret } : {}), id };
    out.push({ id, ...sanitize(merged) });
  }
  return out;
}

export function redactAccounts(accounts: Account[]): Array<Record<string, any>> {
  return accounts.map((account) => ({ ...account, appSecret: account.appSecret ? "saved" : "" }));
}

export function configured(settings: Settings): { ok: boolean; reason?: string } {
  if (!settings.appId.trim()) return { ok: false, reason: "缺少 appId：请在 QQ 开放平台 → 开发设置中获取 AppID" };
  if (/\s/.test(settings.appId)) return { ok: false, reason: "appId 不能包含空白字符" };
  if (!settings.appSecret.trim()) return { ok: false, reason: "缺少 appSecret：请在 QQ 开放平台 → 开发设置中获取 AppSecret" };
  if (/\s/.test(settings.appSecret)) return { ok: false, reason: "appSecret 不能包含空白字符" };
  for (const [label, value] of [["apiBase", settings.apiBase], ["tokenUrl", settings.tokenUrl]] as const) {
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: label + " 必须为 http(s) 地址" };
    } catch { return { ok: false, reason: label + " 不是合法 URL" }; }
  }
  return { ok: true };
}
