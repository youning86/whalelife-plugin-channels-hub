/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerTelegramPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/telegram/",
    channel: "telegram",
    title: "Telegram",
    description: "每个 Telegram Bot 账号一个长轮询连接；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此 Telegram 账号", type: "checkbox" },
      { name: "botToken", label: "Bot Token", type: "password", secret: true, placeholder: "从 @BotFather 获取，例如 123456:ABC...", hint: "只写不回显；错误提示不会带出令牌。" },
      { name: "apiBase", label: "Bot API 地址", type: "text", placeholder: "https://api.telegram.org", hint: "默认官方地址；自建 Bot API 服务器可改成本机 http(s) 地址。" },
      { name: "pollTimeoutSec", label: "长轮询等待秒数（1–60）", type: "number", min: 1, max: 60 },
      { name: "requestTimeoutMs", label: "普通 API 超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>Telegram 侧准备</h2><p class=\"hint\">每个账号填一个 BotFather 机器人的 token；多个账号可分别使用不同 bot。如需在群里接收所有消息，可在 BotFather 用 <code>/setprivacy</code> 关闭隐私模式，或在父插件保持「群聊只理会 @ 机器人」。长轮询不需要公网 Webhook。</p></section>",
  });
}
