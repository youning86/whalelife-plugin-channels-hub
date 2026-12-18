/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerFeishuPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/feishu/",
    channel: "feishu",
    title: "飞书",
    description: "每个飞书自建应用账号一条事件长连接；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此飞书账号", type: "checkbox" },
      { name: "appId", label: "App ID", type: "text", placeholder: "cli_xxxxxxxxxxxxxxxx", hint: "飞书开发者后台 → 凭证与基础信息 → App ID。" },
      { name: "appSecret", label: "App Secret", type: "password", secret: true, placeholder: "凭证与基础信息 → App Secret", hint: "只写不回显；错误提示不会带出密钥。" },
      { name: "apiBase", label: "飞书开放平台地址", type: "text", placeholder: "https://open.feishu.cn", hint: "国内版默认 https://open.feishu.cn；国际版 Lark 可填 https://open.larksuite.com。" },
      { name: "requestTimeoutMs", label: "OpenAPI 请求超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>飞书开发者后台准备</h2><p class=\"hint\">每个应用账号独立一套 App ID/App Secret。1. 创建企业自建应用并添加「机器人」能力；2. 在「事件与回调 → 事件配置」选择<strong>使用长连接接收事件</strong>并保存（需先启动本插件）；3. 添加事件「接收消息 im.message.receive_v1」；4. 开通权限 <code>im:message</code>、<code>im:message:send_as_bot</code>、<code>im:resource</code>，群聊按需开通 <code>im:message.group_at_msg:readonly</code> 或 <code>im:message.group_msg</code>；5. 创建版本并发布。长连接不需要公网回调地址。群聊中飞书默认只推送 @ 机器人的消息。</p></section>",
  });
}
