/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 钉钉插件账号配置：每个账号独立 ClientID / ClientSecret（应用 AppKey / AppSecret）；过滤/权限/人格路由全部在父插件。 */
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../../../shared/accounts.ts";

export type Settings = {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  /** 钉钉 OpenAPI 地址（网关连接 / accessToken / 机器人收发 / 文件下载）；官方默认 https://api.dingtalk.com。 */
  apiBase: string;
  /** 旧版媒体上传地址（/media/upload）；官方默认 https://oapi.dingtalk.com。 */
  oapiBase: string;
  requestTimeoutMs: number;
};

export type Account = Settings & { id: string };
export type AccountsConfig = { schemaVersion: 2; accounts: Account[] };

export const CONFIG_FILE = "config.json";

export const DEFAULTS: Settings = {
  enabled: true,
  clientId: "",
  clientSecret: "",
  apiBase: "https://api.dingtalk.com",
  oapiBase: "https://oapi.dingtalk.com",
  requestTimeoutMs: 15000,
};

const LEGACY_KEYS = ["enabled", "clientId", "clientSecret", "apiBase", "oapiBase", "account", "requestTimeoutMs"];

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

function normalizeBase(value: string, fallback: string): string {
  const raw = value.trim().replace(/\/+$/, "");
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash) return raw;
  } catch { /* 回退默认 */ }
  return fallback;
}

export function sanitize(raw: unknown): Settings {
  const source = objectOf(raw);
  return {
    enabled: flag(source.enabled, DEFAULTS.enabled),
    clientId: text(source.clientId, DEFAULTS.clientId, 160).trim(),
    clientSecret: text(source.clientSecret, DEFAULTS.clientSecret, 300).trim(),
    apiBase: normalizeBase(text(source.apiBase, DEFAULTS.apiBase), DEFAULTS.apiBase),
    oapiBase: normalizeBase(text(source.oapiBase, DEFAULTS.oapiBase), DEFAULTS.oapiBase),
    requestTimeoutMs: whole(source.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 2000, 60000),
  };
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
    if (typeof patch.clientSecret !== "string" || !patch.clientSecret.trim()) delete patch.clientSecret;
    const previous = currentById.get(id);
    const merged = { ...(previous ? { ...previous } : {}), ...patch, ...(previous && !("clientSecret" in patch) ? { clientSecret: previous.clientSecret } : {}), id };
    out.push({ id, ...sanitize(merged) });
  }
  return out;
}

export function redactAccounts(accounts: Account[]): Array<Record<string, any>> {
  return accounts.map((account) => ({ ...account, clientSecret: account.clientSecret ? "saved" : "" }));
}

export function configured(settings: Settings): { ok: boolean; reason?: string } {
  if (!settings.clientId.trim()) return { ok: false, reason: "缺少 clientId：请填写钉钉开放平台应用的 ClientID（AppKey）" };
  if (/\s/.test(settings.clientId)) return { ok: false, reason: "clientId 不能包含空白字符" };
  if (!settings.clientSecret.trim()) return { ok: false, reason: "缺少 clientSecret：请填写钉钉开放平台应用的 ClientSecret（AppSecret）" };
  if (/\s/.test(settings.clientSecret)) return { ok: false, reason: "clientSecret 不能包含空白字符" };
  for (const [label, value] of [["apiBase", settings.apiBase], ["oapiBase", settings.oapiBase]] as const) {
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: label + " 必须为 http(s) 地址" };
    } catch { return { ok: false, reason: label + " 不是合法 URL" }; }
  }
  return { ok: true };
}
