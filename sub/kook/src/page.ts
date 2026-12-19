/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerKookPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/kook/",
    channel: "kook",
    title: "KOOK",
    description: "每个 KOOK 机器人账号独立 Token 连接开放平台 WebSocket 网关与 v3 REST API；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此 KOOK 账号", type: "checkbox" },
      { name: "token", label: "机器人 Token", type: "password", secret: true, placeholder: "KOOK 开发者平台 → 机器人 → WebSocket 连接模式 Token", hint: "只写不回显；错误提示不会带出令牌。请使用 WebSocket 连接模式生成的 Token。" },
      { name: "apiBase", label: "KOOK API 地址", type: "text", placeholder: "https://www.kookapp.cn/api/v3", hint: "默认官方 v3 API；代理或兼容服务可改成 http(s) 地址。" },
      { name: "heartbeatIntervalSec", label: "WebSocket 心跳间隔（秒，5–120）", type: "number", min: 5, max: 120, hint: "默认 30 秒发送一次 ping（s=2，携带最新 sn）。" },
      { name: "requestTimeoutMs", label: "REST 请求超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>KOOK 开发者平台准备</h2><p class=\"hint\">在 KOOK 开发者平台（developer.kookapp.cn）新建应用 → 进入「机器人」模块 → 开启 <code>WebSocket 连接模式</code> 并复制 Token 填到账号卡片（不要使用 Webhook 模式的 Token）。在「邀请链接」里勾选机器人所需权限并生成链接，用浏览器打开把机器人加入服务器。频道里 @ 机器人的消息、或父插件开启主动插话时未 @ 的群消息会派发给模型；私聊消息直接派发。支持 KMarkdown/卡片/图片/文件/语音/视频入站，文本、图片与语音出站。</p></section>",
  });
}
