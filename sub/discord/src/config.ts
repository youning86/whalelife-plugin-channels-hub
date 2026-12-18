/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** Discord 子插件账号配置：每个账号独立 Bot Token 与 Gateway；过滤/权限/人格路由全部在父插件。 */
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../../../shared/accounts.ts";

export type Settings = {
  enabled: boolean;
  botToken: string;
  apiBase: string;
  requestTimeoutMs: number;
};

export type Account = Settings & { id: string };
export type AccountsConfig = { schemaVersion: 2; accounts: Account[] };

export const CONFIG_FILE = "config.json";

/** GUILDS + GUILD_MESSAGES + DIRECT_MESSAGES + MESSAGE_CONTENT = 37377 */
export const DEFAULT_INTENTS = 1 | 512 | 4096 | 32768;

export const DEFAULTS: Settings = {
  enabled: true,
  botToken: "",
  apiBase: "https://discord.com/api/v10",
  requestTimeoutMs: 15000,
};

const LEGACY_KEYS = ["enabled", "botToken", "apiBase", "account", "requestTimeoutMs"];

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

function normalizeBase(value: string): string {
  const raw = value.trim().replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash) return raw;
  } catch { /* 回退默认 */ }
  return DEFAULTS.apiBase;
}

export function sanitize(raw: unknown): Settings {
  const source = objectOf(raw);
  return {
    enabled: flag(source.enabled, DEFAULTS.enabled),
    botToken: text(source.botToken, DEFAULTS.botToken).trim(),
    apiBase: normalizeBase(text(source.apiBase, DEFAULTS.apiBase)),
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
    if (typeof patch.botToken !== "string" || !patch.botToken.trim()) delete patch.botToken;
    const previous = currentById.get(id);
    const merged = { ...(previous ? { ...previous } : {}), ...patch, ...(previous && !("botToken" in patch) ? { botToken: previous.botToken } : {}), id };
    out.push({ id, ...sanitize(merged) });
  }
  return out;
}

export function redactAccounts(accounts: Account[]): Array<Record<string, any>> {
  return accounts.map((account) => ({ ...account, botToken: account.botToken ? "saved" : "" }));
}

export function configured(settings: Settings): { ok: boolean; reason?: string } {
  if (!settings.botToken.trim()) return { ok: false, reason: "缺少 botToken：请在 Discord Developer Portal 的 Bot 页面获取或重置令牌" };
  if (/\s/.test(settings.botToken)) return { ok: false, reason: "botToken 不能包含空白字符" };
  try {
    const url = new URL(settings.apiBase);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "apiBase 必须为 http(s) 地址" };
  } catch { return { ok: false, reason: "apiBase 不是合法 URL" }; }
  return { ok: true };
}
