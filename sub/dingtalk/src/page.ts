/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerDingTalkPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/dingtalk/",
    channel: "dingtalk",
    title: "钉钉",
    description: "每个钉钉机器人账号独立 ClientID / ClientSecret 以 Stream 模式（WebSocket）接收消息，并通过机器人 OpenAPI 发送群聊/单聊回复；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此钉钉账号", type: "checkbox" },
      { name: "clientId", label: "ClientID（AppKey / 机器人编码）", type: "text", placeholder: "钉钉开放平台 → 凭证与基础信息 → ClientID", hint: "同时在发送消息时作为 robotCode 使用。" },
      { name: "clientSecret", label: "ClientSecret（AppSecret）", type: "password", secret: true, placeholder: "钉钉开放平台 → 凭证与基础信息 → ClientSecret", hint: "只写不回显；错误提示不会带出密钥。" },
      { name: "apiBase", label: "钉钉 OpenAPI 地址", type: "text", placeholder: "https://api.dingtalk.com", hint: "Stream 网关、accessToken、机器人收发与文件下载均走该地址；代理或兼容服务可改成 http(s) 地址。" },
      { name: "oapiBase", label: "媒体上传地址", type: "text", placeholder: "https://oapi.dingtalk.com", hint: "图片/语音上传使用 /media/upload 旧版接口；代理可改成 http(s) 地址。" },
      { name: "requestTimeoutMs", label: "REST 请求超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>钉钉开放平台准备</h2><p class=\"hint\">在钉钉开放平台（open-dev.dingtalk.com）创建企业内部应用 → 添加「机器人」能力 → 发布；复制 ClientID 与 ClientSecret 填到账号卡片。在「事件订阅」选择 <code>Stream 模式推送</code> 并保存（本插件会自动发起 Stream 连接）；在群聊设置中添加机器人。群聊里只有 @ 机器人的消息会派发给模型（可在父插件设置页关闭「群只理会 @」）；单聊直接回复。支持文本、富文本/图片、语音、文件入站，文本/Markdown、图片与语音出站。</p></section>",
  });
}
