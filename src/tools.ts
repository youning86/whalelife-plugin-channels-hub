/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { BaseContext } from "../shared/context.ts";
import type { Hub } from "./hub.ts";

export function registerTools(ctx: BaseContext, hub: Hub): void {
  ctx.tools.register({
    name: "channels_hub_status",
    description: "查看消息渠道中心当前各渠道的过滤/权限策略、子插件连接状态、收发统计与最近入站记录。",
    schema: {},
    danger: "safe",
    async run() {
      return await hub.status();
    },
  });
}
