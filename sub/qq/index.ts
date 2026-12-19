/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 「消息渠道中心 / QQ」子插件入口：支持 accounts 列表，每个账号一个客户端 + 一个 ChannelChild；
 * 宿主注册同一个 hub-qq 渠道 ID + 不同 account（账号 ID），由父插件按 (channel, account) 路由策略/人格/媒体。
 */
import { HUB_SERVICE, type HubApi } from "../../shared/contract.ts";
import type { ChannelChildContext, HostOutgoingMessage } from "../../shared/context.ts";
import { ChannelChild, outgoingMessageFor } from "../../shared/child-runtime.ts";
import { QQClient, testConnection } from "./src/bot.ts";
import { CONFIG_FILE, mergeAccounts, parseConfig, redactAccounts, type Account, type AccountsConfig } from "./src/config.ts";
import { registerQQPage } from "./src/page.ts";

type Slot = { id: string; account: Account; child: ChannelChild; client: QQClient | null };

export async function apply(ctx: ChannelChildContext): Promise<void> {
  const hub = ctx.get<HubApi>(HUB_SERVICE);
  if (!hub) {
    ctx.logger.error("缺少父插件服务 channels-hub，请确认消息渠道中心父插件已启用");
    return;
  }

  let config: AccountsConfig = { schemaVersion: 2, accounts: [] };
  try { config = parseConfig(await ctx.config.read(CONFIG_FILE)); }
  catch (error: any) { ctx.logger.warn("读取 QQ 子插件配置失败，使用空账号列表", { error: String(error?.message ?? error) }); }

  let slots: Slot[] = [];

  const createSlot = async (account: Account) => {
    const slot: Slot = { id: account.id, account, child: null as any, client: null };
    const child = new ChannelChild(ctx, hub, {
      channel: "qq",
      name: "QQ（OneBot 11）",
      account: account.id,
      enabled: account.enabled,
      send: async (message: HostOutgoingMessage, options: { signal: AbortSignal }) => {
        if (!slot.client) throw new Error("QQ 账号 " + slot.id + " 尚未连接，无法发送");
        const signal = AbortSignal.any([options.signal, ctx.signal]);
        const plan = await slot.child.prepareOutbound(message);
        await slot.client.send(outgoingMessageFor(message, plan), { signal }, plan);
      },
    });
    slot.child = child;
    await child.start();
    if (!account.enabled) {
      await child.report("disabled", "账号已停用");
    } else {
      slot.client = new QQClient({ settings: account, child, logger: ctx.logger, signal: ctx.signal });
      await slot.client.start();
    }
    slots.push(slot);
  };

  /** 同步清理（插件停用/重载时走这里，不发起跨插件 RPC）。 */
  const cleanup = () => {
    for (const slot of slots) {
      try { slot.client?.stop(); } catch { /* 已停止 */ }
      slot.client = null;
      try { slot.child.close(); } catch { /* 已释放 */ }
    }
    slots = [];
  };

  /** 重建账号运行时：停旧客户端与适配器，清理父插件总览，再逐账号启动。 */
  const rebuild = async () => {
    const old = slots;
    slots = [];
    for (const slot of old) {
      try { slot.client?.stop(); } catch { /* 已停止 */ }
      slot.client = null;
      try { slot.child.close(); } catch { /* 已释放 */ }
      try { await hub.removeAdapter({ channel: "qq", account: slot.id }); } catch { /* 父插件不可用 */ }
    }
    for (const account of config.accounts) {
      try { await createSlot(account); }
      catch (error: any) { ctx.logger.error("QQ 账号启动失败", { account: account.id, error: String(error?.message ?? error) }); }
    }
  };

  ctx.effect(() => () => { cleanup(); });

  registerQQPage({
    ctx,
    getAccounts: () => redactAccounts(config.accounts),
    saveAccounts: async (input) => {
      const next = mergeAccounts(config.accounts, input);
      await ctx.config.save(CONFIG_FILE, { schemaVersion: 2, accounts: next });
      config = { schemaVersion: 2, accounts: next };
      await rebuild();
    },
    status: async () => {
      const accounts = slots.map((slot) => ({ ...slot.child.status(), id: slot.id }));
      const events = slots.flatMap((slot) => (slot.child.status().events ?? []).map((event: any) => ({ ...event, account: slot.id })))
        .sort((a: any, b: any) => String(b.at ?? "").localeCompare(String(a.at ?? ""))).slice(0, 30);
      return { accounts, events };
    },
    test: async (id: string) => {
      const account = config.accounts.find((item) => item.id === id);
      if (!account) return { ok: false, detail: "找不到已保存的账号 " + id };
      return await testConnection(account);
    },
  });

  await rebuild();
  ctx.logger.info("QQ 子插件已启动", { accounts: config.accounts.map((account) => account.id), enabled: config.accounts.filter((account) => account.enabled).map((account) => account.id) });
}
