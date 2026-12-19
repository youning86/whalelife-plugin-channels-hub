/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { registerChildPage, type ChildPageOptions } from "../../../shared/child-page.ts";

export function registerQQOfficialPage(options: {
  ctx: ChildPageOptions["ctx"];
  getAccounts(): Array<Record<string, any>>;
  saveAccounts(accounts: Array<Record<string, any>>): Promise<void>;
  status(): any | Promise<any>;
  test(id: string): Promise<{ ok: boolean; detail: string }>;
}): void {
  registerChildPage({
    ctx: options.ctx,
    base: "/plugins/channels-hub/qqofficial/",
    channel: "qqofficial",
    title: "QQ 官方机器人",
    description: "每个 QQ 官方机器人账号独立 AppID / AppSecret 连接开放平台 WebSocket 网关与 v2 REST API；消息与媒体统一交给消息渠道中心父插件处理与路由。",
    fields: [
      { name: "enabled", label: "启用此 QQ 官方机器人账号", type: "checkbox" },
      { name: "appId", label: "AppID", type: "text", placeholder: "例如 102000000", hint: "QQ 开放平台 → 开发 → 开发设置中的 AppID。不同账号使用不同 AppID。" },
      { name: "appSecret", label: "AppSecret", type: "password", secret: true, placeholder: "QQ 开放平台 → 开发设置 → AppSecret", hint: "只写不回显；错误提示不会带出密钥。" },
      { name: "sandbox", label: "使用沙箱环境（仅 apiBase 为默认官方地址时生效）", type: "checkbox", hint: "未上线审核阶段可勾选沙箱，切换到 sandbox.api.sgroup.qq.com。" },
      { name: "groupC2C", label: "启用群聊与消息列表单聊（含群全量消息）", type: "checkbox", hint: "订阅 GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE / C2C_MESSAGE_CREATE；群内未 @ 消息可用于 L2 主动插话与群历史。" },
      { name: "guildDirect", label: "启用频道私信", type: "checkbox", hint: "订阅 DIRECT_MESSAGE_CREATE；仅使用 QQ 群/单聊时可不勾选。" },
      { name: "apiBase", label: "QQ 开放平台 API 地址", type: "text", placeholder: "https://api.sgroup.qq.com", hint: "默认官方生产 API；代理或兼容服务可改成 http(s) 地址。" },
      { name: "tokenUrl", label: "Access Token 地址", type: "text", placeholder: "https://bots.qq.com/app/getAppAccessToken", hint: "默认官方 getAppAccessToken；代理可改成 http(s) 地址。" },
      { name: "requestTimeoutMs", label: "REST 请求超时（毫秒）", type: "number", min: 2000, max: 60000 },
    ],
    getAccounts: options.getAccounts,
    saveAccounts: options.saveAccounts,
    status: options.status,
    test: options.test,
    extraHtml: "<section class=\"card\"><h2>QQ 开放平台准备</h2><p class=\"hint\">在 QQ 开放平台（q.qq.com）创建机器人，复制 AppID 与 AppSecret 填到对应账号卡片；在「开发 → 开发设置」为当前服务器出口 IP 配置 IP 白名单。把机器人加入 QQ 群后，在手机 QQ 群聊设置 → 机器人设置中开启「获取群内全部消息」与「机器人主动在群聊内发言」，群聊未 @ 消息与主动插话才能触发。支持群聊、消息列表私聊、频道 @ 消息与频道私信；文本/图片/语音/文件发送均由本子插件按 v2 API 能力处理。</p></section>",
  });
}
