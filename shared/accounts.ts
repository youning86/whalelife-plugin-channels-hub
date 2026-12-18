/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 账号 ID 约定：父插件策略覆盖、子插件 accounts 列表、宿主渠道 account 共用同一个稳定标识。 */
export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_ACCOUNTS_PER_CHANNEL = 20;

export function sanitizeAccountId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return ACCOUNT_ID_PATTERN.test(trimmed) ? trimmed : null;
}
