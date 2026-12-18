/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerQQPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/qq/",
    channel: "qq",
    title: "QQ（OneBot 11）",
    description: "通过 OneBot 11 正向 WebSocket 连到 SnowLuma 等 OneBot 实现；每个账号独立连接，消息与媒体统一交给消息渠道中心父插件。",
    fields: [
      { name: "enabled", label: "启用此 QQ 账号", type: "checkbox", hint: "关闭后断开该账号的 OneBot 连接并卸载其渠道适配器；其它账号不受影响。" },
      { name: "wsUrl", label: "OneBot 正向 WebSocket 地址", type: "text", placeholder: "ws://127.0.0.1:3001/", hint: "每个账号填各自的 SnowLuma/OneBot 正向 WS 地址；跨机部署填局域网地址并映射端口。" },
      { name: "accessToken", label: "访问令牌（access_token）", type: "password", secret: true, placeholder: "对端未设令牌时留空", hint: "取 SnowLuma config/onebot.json 中该 wsServer 的 accessToken；只写不回显。" },
      { name: "selfId", label: "登录 QQ 号（可选）", type: "text", placeholder: "例如 123456789", hint: "用于过滤自己的消息与识别群聊 @；留空时连上后自动读取 get_login_info。" },
      { name: "reconnectMaxMs", label: "重连退避上限（毫秒）", type: "number", min: 1000, max: 600000 },
      { name: "requestTimeoutMs", label: "动作响应超时（毫秒）", type: "number", min: 2000, max: 60000 },
      { name: "heartbeatMs", label: "心跳动作间隔（毫秒）", type: "number", min: 5000, max: 60000, hint: "默认 20 秒发一次 get_status，维持 SnowLuma 的 WebSocket 活跃判定。" },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>SnowLuma 侧准备</h2><p class=\"hint\">每个 QQ 账号对应一个 OneBot 正向 WebSocket（例如不同的 SnowLuma 实例或不同端口）。在 SnowLuma 的 OneBot 设置中启用 wsServers（Universal 角色，默认 127.0.0.1:3001），把 accessToken 填到对应账号卡片。Docker 部署需映射端口；本插件不修改 SnowLuma 配置。</p></section>",
  });
}
