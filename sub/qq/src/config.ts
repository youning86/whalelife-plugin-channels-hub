/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** QQ 子插件账号配置：每个账号独立的 OneBot 连接；过滤/权限/人格路由全部在父插件。 */
import { MAX_ACCOUNTS_PER_CHANNEL, sanitizeAccountId } from "../../../shared/accounts.ts";
import { normalizeWsUrl } from "./connection.ts";

export type Settings = {
  enabled: boolean;
  wsUrl: string;
  accessToken: string;
  selfId: string;
  reconnectMaxMs: number;
  requestTimeoutMs: number;
  heartbeatMs: number;
};

export type Account = Settings & { id: string };
export type AccountsConfig = { schemaVersion: 2; accounts: Account[] };

export const CONFIG_FILE = "config.json";

export const DEFAULTS: Settings = {
  enabled: true,
  wsUrl: "ws://127.0.0.1:3001/",
  accessToken: "",
  selfId: "",
  reconnectMaxMs: 60000,
  requestTimeoutMs: 15000,
  heartbeatMs: 20000,
};

const LEGACY_KEYS = ["enabled", "wsUrl", "accessToken", "selfId", "account", "reconnectMaxMs", "requestTimeoutMs", "heartbeatMs"];

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, fallback: string, max = 400): string {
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

export function sanitize(raw: unknown): Settings {
  const source = objectOf(raw);
  const wsUrl = text(source.wsUrl, DEFAULTS.wsUrl).trim();
  return {
    enabled: flag(source.enabled, DEFAULTS.enabled),
    wsUrl: wsUrl || DEFAULTS.wsUrl,
    accessToken: text(source.accessToken, DEFAULTS.accessToken).trim(),
    selfId: text(source.selfId, DEFAULTS.selfId, 32).replace(/\D/g, ""),
    reconnectMaxMs: whole(source.reconnectMaxMs, DEFAULTS.reconnectMaxMs, 1000, 600000),
    requestTimeoutMs: whole(source.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 2000, 60000),
    heartbeatMs: whole(source.heartbeatMs, DEFAULTS.heartbeatMs, 5000, 60000),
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

function legacyAccount(source: Record<string, unknown>): Account {
  const settings = sanitize(source);
  const id = sanitizeAccountId(source.account) || sanitizeAccountId(settings.selfId) || "default";
  return { id, ...settings };
}

/** 读取配置：支持新的 accounts 列表，也兼容旧版单账号扁平配置（自动迁移成一个账号，ID 取旧 account/selfId/default）。 */
export function parseConfig(raw: unknown): AccountsConfig {
  const source = objectOf(raw);
  if (Array.isArray(source.accounts)) return { schemaVersion: 2, accounts: normalizeList(source.accounts) };
  if (LEGACY_KEYS.some((key) => Object.hasOwn(source, key))) return { schemaVersion: 2, accounts: [legacyAccount(source)] };
  return { schemaVersion: 2, accounts: [] };
}

/** 保存账号列表：校验 ID 唯一；旧账号未提交的密钥字段保持原值。 */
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
    if (typeof patch.accessToken !== "string" || !patch.accessToken.trim()) delete patch.accessToken;
    const previous = currentById.get(id);
    const merged = { ...(previous ? { ...previous } : {}), ...patch, ...(previous && !("accessToken" in patch) ? { accessToken: previous.accessToken } : {}), id };
    out.push({ id, ...sanitize(merged) });
  }
  return out;
}

export function redactAccounts(accounts: Account[]): Array<Record<string, any>> {
  return accounts.map((account) => ({ ...account, accessToken: account.accessToken ? "saved" : "" }));
}

export function configured(settings: Settings): { ok: boolean; reason?: string } {
  const url = normalizeWsUrl(settings.wsUrl);
  if (!url) return { ok: false, reason: "WebSocket 地址无效：请填写 ws://主机:3001/" };
  return { ok: true };
}
