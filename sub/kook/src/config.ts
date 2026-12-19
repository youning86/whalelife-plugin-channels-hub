/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** KOOK 子插件账号配置：每个账号独立机器人 Token；过滤/权限/人格路由全部在父插件。 */
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../../../shared/accounts.ts";

export type Settings = {
  enabled: boolean;
  token: string;
  apiBase: string;
  requestTimeoutMs: number;
  heartbeatIntervalSec: number;
};

export type Account = Settings & { id: string };
export type AccountsConfig = { schemaVersion: 2; accounts: Account[] };

export const CONFIG_FILE = "config.json";

export const DEFAULTS: Settings = {
  enabled: true,
  token: "",
  apiBase: "https://www.kookapp.cn/api/v3",
  requestTimeoutMs: 15000,
  heartbeatIntervalSec: 30,
};

const LEGACY_KEYS = ["enabled", "token", "apiBase", "account", "requestTimeoutMs", "heartbeatIntervalSec"];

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
    token: text(source.token, DEFAULTS.token).trim(),
    apiBase: normalizeBase(text(source.apiBase, DEFAULTS.apiBase)),
    requestTimeoutMs: whole(source.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 2000, 60000),
    heartbeatIntervalSec: whole(source.heartbeatIntervalSec, DEFAULTS.heartbeatIntervalSec, 5, 120),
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
    if (typeof patch.token !== "string" || !patch.token.trim()) delete patch.token;
    const previous = currentById.get(id);
    const merged = { ...(previous ? { ...previous } : {}), ...patch, ...(previous && !("token" in patch) ? { token: previous.token } : {}), id };
    out.push({ id, ...sanitize(merged) });
  }
  return out;
}

export function redactAccounts(accounts: Account[]): Array<Record<string, any>> {
  return accounts.map((account) => ({ ...account, token: account.token ? "saved" : "" }));
}

export function configured(settings: Settings): { ok: boolean; reason?: string } {
  if (!settings.token.trim()) return { ok: false, reason: "缺少 token：请在 KOOK 开发者平台 → 机器人 → WebSocket 连接模式中获取 Token" };
  if (/\s/.test(settings.token)) return { ok: false, reason: "token 不能包含空白字符" };
  try {
    const url = new URL(settings.apiBase);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "apiBase 必须为 http(s) 地址" };
  } catch { return { ok: false, reason: "apiBase 不是合法 URL" }; }
  return { ok: true };
}
