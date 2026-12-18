/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerDiscordPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/discord/",
    channel: "discord",
    title: "Discord",
    description: "每个 Discord Bot 账号一条 Gateway 连接；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此 Discord 账号", type: "checkbox" },
      { name: "botToken", label: "Bot Token", type: "password", secret: true, placeholder: "Discord Developer Portal → Bot → Reset Token", hint: "只写不回显；错误提示不会带出令牌。" },
      { name: "apiBase", label: "Discord API 地址", type: "text", placeholder: "https://discord.com/api/v10", hint: "默认官方 v10 API；代理或兼容服务可改成 http(s) 地址。" },
      { name: "requestTimeoutMs", label: "REST 请求超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>Discord Developer Portal 准备</h2><p class=\"hint\">每个 Bot 账号在 Discord Developer Portal 创建 Application → Bot，复制或重置 Token 填到对应账号卡片；在 Privileged Gateway Intents 开启 <code>Message Content Intent</code>。把机器人邀请进服务器（或通过私信使用）。频道 ID 可在开发者模式右键频道「复制频道 ID」，用于父插件按账号设置白名单/黑名单。</p></section>",
  });
}
