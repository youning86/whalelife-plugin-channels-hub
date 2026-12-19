# WhaleLife 插件：消息渠道中心（channels-hub）

参考 [AstrBot](https://github.com/AstrBotDevs/AstrBot) 的渠道运行模式，把「平台接入」和「消息/媒体处理」拆开：

- **多账号**：每个子插件配置使用 `accounts` 列表（`id` + 独立凭据），每个账号各自一条平台连接/客户端，并以相同的 `hub-<渠道>` 渠道 ID + 不同宿主 `account` 注册；父插件按 `(channel, account)` 统一路由策略、人格、限频与统计。旧的单账号扁平配置会自动迁移为一个账号，无需手工重配。
- **多人格路由**：每个渠道有默认人格路由，可被单个账号覆盖。`persona: "active"` 跟随宿主当前 Web 人格（`personaMode: "active"`）；也可以固定为宿主中存在的人格 ID（注册为 `adapter.persona`）。父插件设置页从 `ctx.personas.list()` 读取候选并校验；策略变更时子插件重注册适配器即时切换。
- **父插件 `channels-hub`** 负责平台无关的全部公共处理：
  - 去重、单聊/群聊开关、白名单/黑名单（黑名单优先级最高：命中用户/群聊不管是否 @、是否管理员都直接丢弃，不进历史、不触发主动插话、不下载附件、不调用模型）、管理员白名单/限频例外、群聊 @/回复/称呼触发、群聊历史回溯、关键词/前缀过滤、限频、正文截断、peer 生成、权限档位、账号级策略覆盖、人格路由；L2 Router 默认关闭的**主动插话**（用户启用后配置概率、消息间隔、同群/同发送者冷却）；
  - **统一入站文本清洗**（`shared/text.ts`）：剔除 XML/JSON 卡片载荷、原始 CQ 码、撤回/系统提示与表情码，保留 `[语音]`/`[视频]`/`[文件：…]` 等语义占位；
  - **统一引用上下文**：子插件识别回复/引用 Bot 或开头称呼 Bot 名称并归一为 `mentioned: true`，把可选的 `quote`/`replyTo` 交给父插件；父插件清洗引用正文并以 `[引用内容（背景资料）：…]` 前缀注入上下文；
  - **可观测性**：按原因统计丢弃（`not_mentioned`、黑白名单、关键词、限频、过期、撤回等），并单独累计媒体/ASR 失败、TTS 成功/失败/无服务、适配器重连次数；
  - **统一媒体处理（优先调用「听说读写」omni 插件）**：子插件只把文本、图片、音频、文件、视频等原始附件交上来；
    - 图片校验 PNG/JPEG/WebP 后交宿主多模态，同时把原图缓存到 `data/media/`（默认保留 7 天、受 `cacheMaxFileBytes` 限制）并在正文写入【图片已缓存】路径块，便于 Agent 之后保存/转发到持久资产库；无效/不支持的图片同样缓存为本地路径；
    - **音频**交给 omni「听」转写（由 omni 负责远程多风格 ASR、SILK 解码、ffmpeg 转码）；omni 缺失或调用失败时缓存音频文件并把路径与说明交给模型（不再兼容旧的 zonos 插件）；
    - **txt/md 等文本类文件**不展开正文、不交给 omni.read：把原始文件缓存到 `data/media/`，只把缓存路径和说明交给模型，由模型决定是否按需读取（如 `omni_read` 等文件工具）；
    - **非文本文件与视频**优先交给 omni「读」：`omni.read` 处理 PDF/图片/视频抽帧与音轨转写；视频按 `maxVideoBytes` 下载；
    - **omni 未安装或调用失败时的统一回退**：把原始音频/非文本文件/视频/无效图片落盘缓存到本插件 `data/media/`，在正文写入缓存绝对路径与说明；**单个缓存文件超过 `cacheMaxFileBytes` 上限的直接不保存**（只留原占位）；
    - **缓存保留与大小限制**：`data/media/` 所有照片/视频/语音/文件默认最多保留 **7 天**（`cacheRetentionDays` 可配置），单个缓存文件默认上限 **16 MiB**（`cacheMaxFileBytes` 可配置）；QQ 群文件/群空间上传通知（`group_upload`）默认不下载、不缓存，除非 LLM 主动要求保存；
    - 文本类文件缓存开关、最大附件数、票据有效期、视频上限、缓存保留天数/单文件上限均可配置；平台撤回/删除事件清理待提交票据与群历史；
  - **出站 TTS**：父插件按渠道 `ttsMode` 调用 omni「说」合成语音（omni 未启用/不可用时自动回退文本）；默认 `ttsMode="auto"` 由 Agent 每轮通过 `channels_hub_reply_mode` 工具自主选择文字或语音（未调用默认文字；语音合成失败自动回退文字），也支持固定 `off` / `voice_only` / `voice_and_text`；`zonos` / `voice` 旧插件已被 omni 上位替代，不再接入；
  - **Agent 主动发送图片**：新增工具 `channels_hub_send_image`，Agent 在本轮回复前附上图片路径（绝对路径，或相对 omni 工作区的路径；支持 PNG/JPEG/WebP，单张 ≤4 MiB、单条回复最多 16 张且合计 ≤16 MiB）或 http/https 图片地址，图片会在文字回复前随本条回复发送，失败/超限不会排队；不负责图片来源或图库管理；
  - **暂时禁言（`channels_hub_mute`）**：管理员在群里明确 @ 机器人要求「闭嘴 / 安静 / 别说话 / 暂停本群」时，Agent 调用该工具把当前群聊/频道暂时屏蔽；默认时长取渠道/账号策略的 `muteDefaultMinutes`（默认 **15 分钟**，可在设置页调整为 1–1440 分钟），也可在工具 `minutes` 参数临时指定 1–1440 分钟。禁言按「渠道 + 账号 + 群会话」维度生效，期间该群消息默认**不触发**（返回 `group_muted` 且 `observed: true`：不回复、不调用模型、不触发主动插话 Router、不下载附件、不处理媒体；已签发未提交的媒体票据 submit 时同样不触发），但和普通未触发群消息一样**正文仍正常记入群历史缓存条目**，后续管理员 @ 机器人或到期恢复时会作为最近群历史上下文带出；**唯一例外是管理员明确 @ 机器人的消息无视屏蔽照常放行**（管理员 @ 其他群友、管理员普通消息、非管理员 @ 都按普通消息处理，仍不触发）；只有策略 `admins` 里的管理员能调用；到期自动恢复；`Hub.status().mutes` 暴露当前生效的禁言列表；
  - **群聊软黑名单（防频繁 @ 刷屏）**：同一渠道 + 机器人账号下，一个非管理员账号在任意群聊 **60 秒内明确 @ 机器人次数严格超过阈值**（设置页「软黑名单：每分钟 @ 机器人次数阈值」，默认 3，即 60 秒内第 4 条；0 关闭）时，自动加入软黑名单 **20 分钟**（`softBlacklistMinutes` 可调 1–1440 分钟）。软黑名单期间降低触发频率：该账号未 @ 消息不触发主动插话；@ 消息每隔冷却秒数（`softBlacklistCooldownSec`，默认 60 秒，5–3600）最多触发一次，其余消息不触发但正文仍正常记入群历史缓存（`soft_blacklisted`、`observed: true`，不进入主动插话 Router、不签发 collect 票据、不下载附件）；期间该账号触发的回复一律不引用原消息（`quote=false`，Agent 显式 `channels_hub_quote_reply` 仍可覆盖），其他账号与管理员不受影响。软黑名单按「渠道 + 机器人账号 + 发送者账号」跨群生效，到期自动解除（不进主动插话 Router、不加黑名单名单字段，状态通过 `Hub.status().softBlacklist` 暴露）；
  - **默认引用策略由策略复选框「群聊被 @ 时引用原消息」（`quoteOnMention`，默认勾选）决定**：宿主会自动把入站消息 ID 作为 `replyTo` 传给适配器；私聊（`direct:`）默认直接发送并去掉该引用；群聊中只有明确 @ 机器人触发（平台 @ 实体/标记/手打 @ 机器人名，`atMentioned=true`）**且 `quoteOnMention=true`** 的消息默认保留引用（引用/@ 原消息）；取消该复选框后，@ 触发的回复也默认直发不引用。无论开关如何，回复机器人消息、开头称呼机器人名、未 @ 全量消息触发的回复，以及群聊 **L2 Router 主动插话** 都默认直发不引用。父插件对这些默认直发的群聊回复在派发时打上一次性 `plan.quote=false`（QQ/QQ 官方机器人/钉钉/KOOK/飞书/Telegram/Discord 统一在 `outgoingMessageFor` 处理）；只有 Agent 需要明确引用/回复某条原消息时调用 `channels_hub_quote_reply`，显式 `plan.quote=true` 才保留引用（优先级最高，不受复选框影响；一次性，10 分钟未消费自动过期）；
  - **长回复转图片（防刷屏）**：出站前若回复字符数严格超过 `longReplyToImageThreshold` 且渠道开启 `longReplyToImage`，父插件用内置纯 Node 渲染器把回复排成白底长图 PNG（自动换行、Markdown 轻量降噪、超高自动分页），子插件按平台发送图片；可配置只发图片或同时发送文字版；渲染失败自动回退普通文本/TTS 流程；与 Agent 主动排队的图片合并（合计不超过 16 张，自动分页优先保留）；
  - 总览页与只读状态工具。
- **子插件** 只做各自平台的协议收发与原始内容归一化：
  - `sub/qq`：QQ（OneBot 11，正向 WebSocket，对接 SnowLuma 等实现）
  - `sub/qqofficial`：QQ 官方机器人（开放平台 WebSocket 网关 + v2 REST API，参考 AstrBot `qqofficial` / botpy 协议）
  - `sub/dingtalk`：钉钉（开放平台 Stream 模式 WebSocket + 机器人 OpenAPI，参考 AstrBot `dingtalk` / dingtalk-stream 协议）
  - `sub/kook`：KOOK（开放平台 WebSocket 网关 + v3 REST API，参考 AstrBot `kook` 适配器）
  - `sub/feishu`：飞书（开放平台事件长连接，原生 WebSocket + protobuf pbbp2 帧）
  - `sub/telegram`：Telegram（Bot API `getUpdates` 长轮询）
  - `sub/discord`：Discord（Gateway WebSocket + REST API）

纯 Node 24 内置能力（全局 `WebSocket`、`fetch`、`node:crypto`），**零运行时依赖、无构建步骤**，TypeScript 由 Node 直接剥离类型执行。

- 父插件 ID：`channels-hub`（显示名「消息渠道中心」）
- 子插件完整 ID：`channels-hub/qq`、`channels-hub/qqofficial`、`channels-hub/dingtalk`、`channels-hub/kook`、`channels-hub/feishu`、`channels-hub/telegram`、`channels-hub/discord`
- 宿主 API：`1.x`（使用父/子插件、`ctx.on`/`ctx.emit`、`ctx.optional`、`ctx.personas.list()`、`personaMode: "active"` / `adapter.persona`）
- 可选依赖服务：`omni`（听说读写：听/说/读，唯一音频/文件/视频处理提供者，远程多风格 ASR/TTS + SILK/ffmpeg + 文件/PDF/视频读取；已上位替代旧 zonos / voice 插件）；omni 缺失或调用失败时入站缓存文件路径并说明、出站回退文本，不阻塞文本聊天
- 许可：AGPL-3.0-only（附加条款见 `LICENSE-ADDITIONAL`）

## 与 AstrBot 的对应关系

| AstrBot 渠道模式 | 本插件 |
| --- | --- |
| 多平台适配器（aiocqhttp / Telegram / Discord / Lark 等） | `sub/` 下各子插件，只负责平台协议收发与原始内容归一化 |
| 平台事件归一为统一消息模型 | 子插件产出纯数据 `HubInboundEvent` + 原始 `HubAttachment`（图片/音频/视频/文件/文本），不在子插件里解释媒体 |
| 唤醒检查 / 白名单 / 限频 / 预处理 / 处理 / 回复流水线 | 父插件 `Hub.ingest()` 判定过滤、限频、去重；媒体消息走 `collect(ticket)` → 子插件物化附件 → `submit(ticket, attachments)`，由父插件统一做 ASR / 图片校验 / 文件解码 / 视频占位后生成最终正文与图片 |
| 平台元数据、配置、插件管理台 | `plugin.yaml` 声明父子关系与 `console.groupChildren: true`，父插件页面统一管理策略与媒体/TTS 开关，子插件页面只管理连接凭据 |
| 权限/命令等横切能力 | 父插件策略的 `admins`、`permission`、`ttsMode` 与事件广播 `plugin:channels-hub:policy-changed` |
| 语音/媒体工具接入 | 父插件通过 `ctx.optional("omni")` 接入「听说读写」（听=ASR、说=TTS、读=文件/视频/图片），是唯一提供者；未处理媒体缓存于 `data/media/` |

## 消息与媒体流

### 入站（文本 / 图片 / 音频 / 文件 / 视频）

```text
平台事件
  │
  ▼
子插件：协议解析 + 归一化（只产出正文与原始附件引用；不下载、不解释媒体）
  │  HubInboundEvent（纯数据 RPC）
  ▼
父插件 channels-hub 服务 ingest()
  ├─ 校验事件字段（含可选 quote/replyTo 引用摘要）
  ├─ 去重（渠道+账号+messageId，30 分钟 / 最多 5000 条）
  ├─ decide()：启停、单聊/群聊、黑名单优先丢弃（不管是否 @、是否管理员）、白名单与管理员例外、前缀、关键词、群 @/回复/称呼判定；
  │            并统一清洗入站噪音（XML/卡片/CQ 码/撤回提示/系统提示/表情码）
  ├─ 群聊未 @：只写入群历史环，返回 drop(not_mentioned, observed:true)
  ├─ 限频（按渠道+发送者滑动窗口，管理员豁免）
  ├─ 纯文本消息：可选引用前缀 → 生成 peer、senderProfile、群历史前缀并返回 dispatch
  └─ 带媒体消息：签发一次性票据（TTL 可配），返回 collect(ticket, limits)
  │
  ▼
子插件：收到 collect 后才按平台协议物化附件（下载/取资源），按 limits 截断
  │  attachments: [{ kind, mime?, filename?, size?, data? }, ...]
  ▼
父插件 channels-hub 服务 submit(ticket, attachments)
  ├─ 图片：校验 PNG/JPEG/WebP（魔数）≤ 4 MiB、最多 16 张 → 交给宿主多模态；
  │        合法图片同时缓存原图到 data/media/（7 天 TTL / cacheMaxFileBytes 上限）→ 正文写入【图片已缓存：名字】+路径；
  │        无效/不支持的图片 → 缓存原图到 data/media/，正文写入路径与说明
  ├─ 音频：调用 omni.transcribe（听说读写「听」）→ 转写成功追加 "【语音转写】文字"；
  │        omni 缺失或调用失败 → 缓存音频到 data/media/，正文写入路径与说明；
  │        关闭转写/无字节/超限 → "[语音]" 占位
  ├─ 文件：txt/md 等文本类文件不展开正文 → 只缓存原始文件到 data/media/，正文给【文本文件已缓存：名字】+路径，
  │        由模型决定是否用文件工具按需读取；关闭文本缓存 → "[文件：名字]" 占位；
  │        非文本文件优先 omni.read（听说读写「读」：PDF/图片等）→ "【文件：名字 · 听说读写处理】…"；
  │        omni 缺失/调用失败 → 缓存原文件到 data/media/，正文写入路径与说明；超限/没拿到字节/缓存超限 → "[文件：名字]" 占位
  ├─ 视频：子插件按 maxVideoBytes 下载字节 → 优先 omni.read(kind:"video", native:true)（抽帧/ASR 转写）→
  │        omni 开启「优先用主模型读图」时返回抽帧图片，父插件把 JPEG 抽帧随本条消息附给主模型（受 16 张/16 MiB 宿主上限约束），
  │        正文写入 "【视频：名字 · 听说读写处理】时长/抽帧数/音频转写/说明"；未开启或旧版 omni 只返回文本摘要时写入摘要文本；
  │        omni 缺失/调用失败（含无音频且未配读模型）→ 缓存原视频到 data/media/，正文写入路径与说明；无字节/超限 → "[视频：名字]" 占位
  ├─ 合并正文；仍为空且无图片 → drop(empty)
  └─ 附群历史、截断到宿主 15900 字符上限，返回最终 dispatch（正文 + 图片）
  │
  ▼
子插件：把父插件生成的 message + images 交给宿主 ctx.channels 的 handle.receive
  │
  ▼
WhaleLife 主干：人格、记忆、会话、模型、工具、回复
```

### 出站（长回复转图片 / 文本 / TTS 语音）

```text
主干 adapter.send(text)
  │
  ▼
子插件：先调用父插件 prepareOutbound({ channel, account, peer, text })
  ├─ 清理模型复述的【历史来源 …】标注
  ├─ 取出并清空 Agent 本轮通过 channels_hub_quote_reply 设置的显式引用标记（仅该标记为 true 时私聊保留 replyTo，群聊默认仍引用）
  ├─ 取出并清空 Agent 本轮通过 channels_hub_send_image 排队的图片（一次性，10 分钟未发送自动过期）
  │     这些图片会附加到下方各返回分支的 plan.images（与文字/语音/长回复图片一起发送）
  ├─ longReplyToImage=true 且 Unicode 字符数 > longReplyToImageThreshold：
  │     内置字体渲染为 PNG（640 宽、自动换行、超高按页高 3600 自动分页）
  │     成功 → { text: keepText ? 原文 : "", images: [长回复分页..., Agent 排队图片...], imageApplied:true }
  │     该条跳过 TTS；keepText=false 只发图片、true 图片+文字都发
  │     渲染失败 → 记录 imageError，继续走下方普通文本/TTS 流程
  ├─ 该渠道 ttsMode = off → 返回 { text }
  ├─ ttsMode = auto（默认）：读取 Agent 本轮通过 channels_hub_reply_mode 选择的一次性回复方式
  │     text / 未选择 → 返回 { text }；voice → 按下方 voice_only 流程合成
  │     （选择用后即消，10 分钟未消费自动过期；语音合成失败自动回退 { text, ttsError }）
  ├─ voice_only / voice_and_text：
  │     调用「听说读写」omni.synthesize（说，多风格远程 TTS），合成 { mime, base64 }
  │     voice_only → { text: "", voice }；合成失败/未启用 → 回退 { text, ttsError }
  │     voice_and_text → { text, voice }
  └─ 未安装 omni TTS → 返回 { text, ttsError }
  │  HubOutboundPlan
  ▼
子插件按返回计划发送（顺序：语音 → 图片 → 文字；先经 outgoingMessageFor 处理：私聊默认移除 replyTo 直接发送；群聊只有 @ 触发且策略 `quoteOnMention=true` 的消息默认保留 replyTo，非 @ 触发、关闭 quoteOnMention 的 @ 触发与主动插话由父插件标记 quote=false 移除 replyTo；Agent 显式 quote=true 时任何场景都保留引用；首条承载 replyTo 引用）：
  - QQ：voice → OneBot record 段（base64://）；image → image 段（base64://）；text → 切分后 send_private_msg / send_group_msg
  - 飞书：voice → 上传音频文件并发 file 消息；image → `/open-apis/im/v1/images` 上传后发 image 消息；text → 3000 字切分的 text 消息
  - Telegram：voice → sendAudio（multipart）；image → sendPhoto（multipart，首张带 reply_to_message_id）；text → 4000 字切分 sendMessage
  - Discord：voice → multipart 上传音频附件；image → multipart 上传图片附件（首张带 message_reference）；text → 1900 字切分并禁用 mention 解析
```

父插件不持有任何平台连接或密钥；子插件不持有过滤/权限/AI/ASR/TTS 配置。父子之间只通过纯数据 RPC 与事件通信，不传递回调对象。

**暂时禁言（`channels_hub_mute`）**：管理员在群聊/频道里明确 @ 机器人要求闭嘴时，Agent 调用 `channels_hub_mute({ minutes? })`：不传 `minutes` 使用当前渠道/账号策略的 `muteDefaultMinutes`（默认 15 分钟），传入时必须是 1–1440 的整数分钟。工具校验当前会话是群聊（私聊/网页会话报错）且 `session.sender` 在该策略 `admins` 中（非管理员/无法确认发送者报错），随后按「渠道 + 账号 + 群会话（`group:<conversationId>` 第一段）」记录到期时间。禁言期间该群任何入站消息（无论是否 @、是否管理员、普通消息或带媒体）默认**不触发**：返回 `drop(group_muted)` 且 `observed: true`，不进入主动插话 Router、不走限频、不签发 collect 票据或处理附件，但正文仍正常 `#remember` 进群历史缓存环（与普通未 @ 群消息同款缓存条目），管理员之后 @ 机器人时通过 `【群聊最近 N 条】` 作为上下文带出；**管理员明确 @ 机器人的消息是唯一例外**（`atMentioned=true` 且发送者在 `admins` 中），无视屏蔽照常放行（包括其待提交媒体票据）；管理员 @ 其他群友或普通消息仍按普通消息处理（不触发但进历史缓存）。禁言到期后下一条消息自动恢复正常，无需手动解除。工具返回值包含 `muted`、`minutes`、`startedAt`、`until`、`remainingSeconds` 与说明。

**软黑名单（频繁 @ 防刷屏）**：按「渠道 + 机器人账号 + 发送者账号」记录明确 @ 机器人的时间戳（60 秒滑动窗口，仅统计非管理员且已通过黑名单/关键词等策略判定的群聊 @ 消息）。当同一发送者在窗口内明确 @ 机器人的次数严格超过 `softBlacklistMentionLimit`（默认 3，即第 4 条；`0` 关闭）时，立即加入软黑名单 `softBlacklistMinutes` 分钟（默认 20 分钟），并清空该账号的 @ 计数；被软黑名单的触发本身不触发、不派发，但正文进入群历史缓存。软黑名单期间（同一渠道/机器人账号下跨群生效）：
- 该账号的未 @ 群消息不触发主动插话 Router（`activeInterject` 也不触发）；
- 该账号明确 @ 机器的消息仅在距上次允许触发满 `softBlacklistCooldownSec` 秒（默认 60 秒，5–3600）时允许触发一次，其余 @ 消息不触发（不进入 Router、不走限频、不签发 collect 票据、不处理附件），但正文正常记入群历史缓存，返回 `drop(soft_blacklisted, observed: true)`；
- 允许触发的那条走正常派发/媒体两阶段流程，但其回复在本轮统一打上禁引用标记 `plan.quote=false`，子插件通过 `outgoingMessageFor` 去掉 `replyTo`，即回复不引用原消息；Agent 显式调用 `channels_hub_quote_reply` 时仍优先保留引用；
- 管理员账号完全不受软黑名单限制，也不计入 @ 次数；其他账号不受影响；
- 软黑名单与触发计数仅保存在内存中（重启清零），到期自动清理；`Hub.status().softBlacklist` 返回当前生效条目与剩余秒数，最近入站记录/`byReason` 可看到 `soft_blacklisted`。

**Agent 主动发图**：Agent 在一轮对话中调用 `channels_hub_send_image({ path })`（本地路径；绝对路径，或相对 omni 工作区的路径，便于直接使用 omni SVG/ComfyUI/自存图库返回的路径）或 `{ url }`（http/https，不跟随重定向、20 秒超时、≤4 MiB）。工具校验图片魔数与大小后把图片排入当前渠道会话的本条回复队列，支持多次调用累积；最终回复时 `prepareOutbound` 把图片合并进 `HubOutboundPlan.images`，各子插件按「语音 → 图片 → 文字」顺序发送，文字作为配文。未发送的队列 10 分钟自动失效；超过 16 张 / 单张 4 MiB / 合计 16 MiB 会在工具调用时直接报错，不会部分排队。仅支持 PNG/JPEG/WebP。

## 目录结构

```text
whalelife-plugin-channels-hub/
├─ plugin.yaml                 父插件清单（sub: [...]，optionalDepends: [omni]）
├─ index.ts                    父插件入口：配置、可选 omni 绑定、媒体缓存、Hub、页面、工具、服务
├─ shared/                     父子共享契约/工具
│  ├─ contract.ts              pure-data 类型、附件/collect/submit/outbound 契约
│  ├─ context.ts               宿主公开契约的结构化类型（含 ctx.optional）
│  ├─ child-runtime.ts         子插件共用：注册适配器、两阶段过闸、媒体上报、出站计划
│  ├─ child-page.ts            子插件通用设置页
│  ├─ media.ts                 图片嗅探、安全二进制下载（禁重定向/凭据/超时/上限）、MIME 推断
│  └─ text.ts                  peer 解析、长文本切分、来源标注清理、入站噪音清洗、引用格式化、Bot 称呼识别
├─ src/
│  ├─ config.ts                父插件策略、媒体/TTS 配置与收敛
│  ├─ policy.ts                平台无关的纯策略判定
│  ├─ router.ts                L2 消息渠道 Router：主动插话间隔/冷却/概率仲裁
│  ├─ media.ts                 父插件媒体处理：图片校验、omni 音频/文件/视频处理与缓存路径回退
│  ├─ media-cache.ts           未处理媒体落盘缓存（data/media/，安全命名/TTL/容量清理）
│  ├─ text-image.ts            长回复转图片：纯 Node TrueType 解析/光栅化 + PNG 编码 + 自动换行分页
│  ├─ hub.ts                   Hub 运行时（去重/限频/票据/媒体/群历史/统计/长回复转图片/TTS 策略）
│  ├─ page.ts                  父插件统一设置页（左侧竖排标签 + 渠道卡片 + 账号标签 + 媒体/长回复转图片/TTS）
│  └─ tools.ts                 工具 channels_hub_status（只读状态）、channels_hub_reply_mode（Agent 自主选择本条文字/语音）、channels_hub_quote_reply（Agent 显式要求引用原消息）、channels_hub_mute（管理员要求闭嘴时暂时禁言当前群，默认 15 分钟可调）、channels_hub_send_image（Agent 附图片路径随本条回复发送图片）
├─ assets/
│  ├─ NotoSansSC-Medium-gb2312.ttf  内置中文字体子集（GB2312 常用字 + 英文/数字/标点）
│  └─ OFL-NotoSansCJK.txt           字体授权（SIL Open Font License 1.1）
├─ sub/
│  ├─ qq/                      QQ 子插件（OneBot 11）
│  ├─ qqofficial/              QQ 官方机器人子插件（开放平台 Gateway + v2 REST）
│  ├─ dingtalk/                钉钉插件（Stream 模式 + 机器人 OpenAPI）
│  ├─ kook/                    KOOK 子插件（WebSocket 网关 + v3 REST）
│  ├─ feishu/                  飞书子插件（长连接）
│  ├─ telegram/                Telegram 子插件（长轮询）
│  └─ discord/                 Discord 子插件（Gateway + REST）
├─ tests/                      父插件策略/Hub/媒体/子运行时/页面测试
└─ scripts/
   ├─ test-docker.mjs          在 node:24-alpine 里跑全部单元测试
   └─ test-whalelife-docker.mjs 真实 WhaleLife Linux 镜像端到端测试（含媒体/ASR/TTS）
```

## 安装与启用

1. 把仓库放到宿主的 `plugins/channels-hub/`（保持 `sub/` 子目录结构；父插件 `plugin.yaml` 的 `sub:` 列表决定允许发现哪些子插件）。
2. 刷新控制台或重启 WhaleLife。父插件与已存在的子插件会自动加载；`console.groupChildren: true` 会让控制台在「消息渠道中心」工作区里以标签页方式收纳子插件。
3. 打开「消息渠道中心」设置页：
   - 「主插件媒体处理」配置 ASR 开关、文本文件读取、文件下载上限与单文件字符上限；
   - 页面采用与「听说读写」插件一致的左侧竖向平铺标签栏：`概览`（适配器总览 + 统计 + 最近入站记录）、`媒体处理`（ASR / 文本文件读取 / 文件上限 / 最大附件数 / 票据有效期）以及 `QQ`、`QQ 官方`、`钉钉`、`KOOK`、`飞书`、`Telegram`、`Discord` 七个渠道；左侧标签带图标、副标题与启用状态圆点，支持键盘方向键切换，窄屏自动变为横向滚动；
   - 每个渠道一张卡片，用卡片顶部标签页在「渠道默认策略」与各已配置账号之间切换；渠道有几个已配置账号就自动出现几个账号标签页（新增/删除账号后刷新本页即可），七个渠道采用同一模式（过滤、白名单、管理员、群聊规则、限频、权限、TTS 回复模式、人格路由与账号覆盖都在对应标签页内）；
   - 每个渠道子插件页标题下还有「启用此渠道」复选框：切换后无需点保存按钮，立即调用父插件 `setChannelEnabled` 持久化并广播策略变更；渠道默认 `enabled=false` 时整个渠道（含账号级覆盖）立即停止入站放行，且父插件左侧竖向标签栏隐藏该渠道；重新启用后恢复显示（账号级覆盖的原有 enabled 值保留）。
   - 下方总览显示各子插件上报的账号、连接状态与最近入站记录。
4. 点对应子插件标签页，用「添加账号」逐个创建账号卡片（账号 ID + 该账号的凭据）并保存；每个已启用账号会建立独立连接，并按父插件当前账号策略注册宿主渠道适配器。旧版单账号配置会自动迁移显示为一个账号。
5. 安装并启用 `omni`「听说读写」插件（在它的设置页配置「听」ASR、「说」TTS 并开启「读」）；消息渠道中心会自动调用它处理音频、文件和视频，以及出站语音。omni 是旧 `zonos` / `voice` 插件的上位替代品，本插件不再接入它们：没有 omni 或调用失败时，出站 TTS 回退纯文本，入站未处理图片/音频/文件/视频缓存到本插件 `data/media/` 并把路径与说明交给模型。
6. 在宿主「模型 / 人格」中确认人格可用；父插件设置页为每个渠道/账号选择消息人格路由（`active` 跟随当前 Web 人格，或固定到某个人格 ID），保存后子插件即时重注册适配器。

> 父插件依赖 `web`、`tools`，可选依赖 `omni`；子插件依赖 `web`、`channels`、`channels-hub`。父插件在 `apply` 中 `ctx.provide("channels-hub", ...)`，子插件加载时才能取到。

## 配置文件位置

所有配置都通过宿主公开的 `ctx.config` 读写，位于对应插件自己的 `data/` 目录：

| 插件 | 本地/仓库运行路径 | NAS Docker 示例（宿主机） |
| --- | --- | --- |
| 父插件统一策略 + 媒体/TTS | `plugins/channels-hub/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/data/config.json` |
| QQ 子插件连接 | `plugins/channels-hub/sub/qq/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/qq/data/config.json` |
| QQ 官方机器人子插件连接 | `plugins/channels-hub/sub/qqofficial/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/qqofficial/data/config.json` |
| 钉钉插件连接 | `plugins/channels-hub/sub/dingtalk/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/dingtalk/data/config.json` |
| KOOK 子插件连接 | `plugins/channels-hub/sub/kook/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/kook/data/config.json` |
| 飞书子插件连接 | `plugins/channels-hub/sub/feishu/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/feishu/data/config.json` |
| Telegram 子插件连接 | `plugins/channels-hub/sub/telegram/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/telegram/data/config.json` |
| Discord 子插件连接 | `plugins/channels-hub/sub/discord/data/config.json` | `/vol2/1000/Docker/whalelife/app/plugins/channels-hub/sub/discord/data/config.json` |

密钥只在服务端使用，设置页不回显；错误提示与日志会对已知密钥做替换脱敏。请勿把这些 `config.json` 提交到公开仓库。

## 父插件统一配置（`src/config.ts`）

### 渠道策略（每个渠道一份）

保存在父插件 `data/config.json` 的 `channels.<qq|qqofficial|dingtalk|kook|feishu|telegram|discord>`；未写字段逐项回退到 `defaults`（缺省取 `DEFAULT_POLICY`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 父插件层面的总开关；关闭后 `ingest` 一律返回 `channel_disabled`，子插件适配器 permission 降为 `off` |
| `direct` / `group` | `true` | 是否接收单聊 / 群聊（频道）消息 |
| `groupRequireMention` | `true` | 群聊只有 @ 机器人的消息才算触发；未 @ 的消息仅进入父插件的群历史环 |
| `quoteOnMention` | `true` | 设置页复选框「群聊被 @ 时引用原消息」：勾选（默认）时群聊明确 @ 机器人触发的回复默认引用（@）那条原消息；取消时 @ 触发的回复也默认直发不引用。不影响回复/称呼/未 @ 触发、主动插话与私聊（始终默认不引用）；Agent 调用 `channels_hub_quote_reply` 仍可显式要求引用 |
| `groupSession` | `"member"` | `member`：每位成员独立会话（peer `group:<群>:<发送者>`）；`group`：整群共用一个会话（peer `group:<群>`）。兼容别名 `peerMode`（`member`/`per_member`/`shared`/`group` 等，见下方术语对照） |
| `permission` | `"ask"` | 直接作为宿主渠道适配器的 `permission`：`off` / `ask` / `full` |
| `persona` | `"active"` | 消息路由人格：`active` 跟随宿主当前 Web 人格；也可填宿主中存在的人格 ID（如 `whale`、`persona_xxx`），保存时校验存在性 |
| `ttsMode` | `"auto"` | 父插件出站 TTS：`auto` 默认由 Agent 每轮用 `channels_hub_reply_mode({mode:"text"|"voice"})` 自主选择本条文字或语音（不调用默认文字，语音合成失败自动回退文字）；`off` 只发文本；`voice_only` 只发语音（合成失败回退文本）；`voice_and_text` 语音与文本都发 |
| `longReplyToImage` | `false` | 超长回复自动转图片（防刷屏）；仅当回复 Unicode 字符数严格大于阈值时生效，开启后该条不再走 TTS |
| `longReplyToImageThreshold` | `300` | 长回复转图片的字数阈值（50–5000）；按 Unicode 字符数计算（emoji 记 1 个字） |
| `longReplyToImageKeepText` | `false` | 转图片时是否同时发送文字版：`false` 只发图片；`true` 图片与原文文字都发 |
| `allowUsers` / `allowGroups` | `[]` | 白名单，空表示不限制；单聊/群聊都检查用户白名单，群聊额外检查群/频道 ID（兼容 `whitelist.users` / `whitelist.groups`） |
| `denyUsers` / `denyGroups` | `[]` | 黑名单，优先级最高：命中的用户/群聊直接丢弃，不管是否 @ 机器人、是否为管理员，都不进历史、不触发主动插话 Router、不下载附件、不进模型（兼容 `blacklist.users` / `blacklist.groups`） |
| `admins` | `[]` | 管理员用户 ID：无视白名单与限频；不单独改变权限档位。**黑名单优先于管理员**，命中黑名单仍直接丢弃 |
| `blockedKeywords` | `[]` | 屏蔽关键词（忽略大小写），命中后整条丢弃且不写入历史 |
| `ignoredPrefixes` | `[]` | 忽略前缀（如 `#`、`!`），正文以它开头时直接忽略且不写入历史 |
| `historyCount` | `5` | 群聊被 @ 时向上回溯多少条历史（文字与音频/文件/视频处理后的摘要都算，0 表示不带，最大 50） |
| `maxTextChars` | `12000` | 单条正文上限（100–15000），超过截断并加 `…[消息过长，已截断]` |
| `rateLimitWindowSec` | `60` | 限频窗口秒数（5–3600） |
| `rateLimitMax` | `20` | 窗口内同一发送者最多触发轮数（0 表示不限频，最大 1000） |
| `muteDefaultMinutes` | `15` | 暂时禁言默认时长（分钟，1–1440）：管理员在群里 @ 机器人要求闭嘴时，`channels_hub_mute` 未显式传 `minutes` 则屏蔽本群该时长；工具参数可临时指定 1–1440 分钟。到期自动恢复，仅管理员可调用；禁言期间消息不触发但正常记入群历史缓存，管理员明确 @ 机器人的消息无视屏蔽放行 |
| `softBlacklistMentionLimit` | `3` | 软黑名单阈值（0–100，0 关闭）：同一渠道+机器人账号下，非管理员账号在任意群聊 60 秒内明确 @ 机器人次数**严格超过**该值时自动加入软黑名单（默认 3，即第 4 条触发） |
| `softBlacklistMinutes` | `20` | 软黑名单持续时长（分钟，1–1440，默认 20），到期自动解除 |
| `softBlacklistCooldownSec` | `60` | 软黑名单期间触发冷却（秒，5–3600，默认 60）：期间该账号未 @ 消息不触发主动插话；@ 消息每隔该冷却秒数最多触发一次，其余不触发但正常进群历史缓存；期间该账号触发的回复不引用原消息（Agent 显式 `channels_hub_quote_reply` 除外） |
| `activeInterjectEnabled` | `false` | L2 Router 主动插话开关；**默认关闭**，需用户主动启用。仅对群聊未 @ 机器人的消息生效 |
| `activeInterjectChance` | `5` | 通过消息间隔与冷却闸门后的触发概率（1–100%） |
| `activeInterjectMinMessages` | `10` | 两次主动插话之间至少先观察到的未 @ 群消息数（0–100） |
| `activeInterjectCooldownSec` | `30` | 同一群两次主动插话的最小间隔秒数（0–3600，0 不限） |
| `activeInterjectUserCooldownSec` | `120` | 同一发送者在同一渠道账号下触发主动插话后的冷却秒数（0–3600，0 不限） |

### 术语/配置对齐

规范配置字段保持不变（已有 `data/config.json` 无需迁移）；`sanitizePolicy` 在读取时接受以下方案术语别名，规范字段存在时以规范字段为准，写回配置只输出规范字段：

| 方案/文档术语 | 本插件规范字段 | 可接受的别名写法（示例） |
| --- | --- | --- |
| `peerMode` | `groupSession` | `"member"` / `"per_member"` / `"per-member"` → `member`；`"group"` / `"shared"` / `"per_group"` / `"per-group"` → `group` |
| `requireMention` | `groupRequireMention` | `true` / `false` |
| `blacklist.users` / `blacklist.groups` | `denyUsers` / `denyGroups` | `blacklist: { users: [...], groups: [...] }`（也接受 `userIds`/`groupIds`/`members`/`chats`） |
| `whitelist.users` / `whitelist.groups` | `allowUsers` / `allowGroups` | `whitelist: { users: [...], groups: [...] }` |
| 群聊“只理会 @ 机器人” | `groupRequireMention` | 父插件设置页与 README 统一使用 `groupRequireMention` |
| 群聊会话归属 | `groupSession` | 父插件设置页与 README 统一使用 `groupSession` |

### 消息渠道 L2 Router（主动插话）

父插件在常规策略通过、但群聊消息未 @ 机器人时进入 Router 仲裁。**默认保持原有行为：未 @ 只记入群历史并静默，不调用模型。**

用户可在渠道默认策略或账号级覆盖中启用主动插话并设置频率：

```jsonc
{
  "activeInterjectEnabled": true,
  "activeInterjectChance": 5,
  "activeInterjectMinMessages": 10,
  "activeInterjectCooldownSec": 30,
  "activeInterjectUserCooldownSec": 120
}
```

判定顺序（全部通过才会派发给宿主模型）：

1. `activeInterjectEnabled=false` → `disabled`，保持静默；
2. 文本为空且无媒体 → `empty`；
3. 本群累计未 @ 消息数不足 `activeInterjectMinMessages` → `min_messages`；
4. 距本群上次主动插话不足 `activeInterjectCooldownSec` → `cooldown`；
5. 距同一发送者上次触发主动插话不足 `activeInterjectUserCooldownSec` → `user_cooldown`；
6. 按 `[0,1)` 随机数与 `activeInterjectChance` 比较未命中 → `chance`；
7. 命中后仍需通过普通限频；通过则派发（带群历史上下文，`recent.reason="active_interject"`），并重置本群消息计数、记录本群与发送者冷却。

- 仅对 `group` 且 `groupRequireMention=true` 的未 @ 消息生效；单聊、已 @ 消息及关闭 @ 要求的群聊按原规则直接派发。
- 未 @ 消息带媒体时同样先走两阶段：Router 命中后返回 `collect`，附件物化并 `submit` 后才派发；未命中不下载媒体。
- Router 状态只保存在内存中（插件重启/重载后清零），与去重、限频、群历史一致；统计通过 `hub.status().stats.router` 暴露（`candidates`、`triggered`、`muted`、`mutedBy`），设置页总览显示主动插话次数。
- **群聊默认引用规则（@ 触发 + `quoteOnMention` 复选框）**：子插件在 `HubInboundEvent.atMentioned` 区分「明确 @ 机器人触发」与「回复机器人/开头称呼/未 @ 全量消息」；父插件仅在群聊、`atMentioned=true`、当前渠道/账号策略的 `quoteOnMention` 为 `true`（设置页复选框「群聊被 @ 时引用原消息」，默认勾选）且发送者不在软黑名单期间时保留默认引用。取消复选框后，@ 触发的回复也和其他群聊触发（含主动插话、软黑名单期间触发的回复）一样在派发时标记一次性禁引用，回复经 `prepareOutbound` 带上 `quote=false`，各子插件通过 `outgoingMessageFor` 去掉 `replyTo` 直接发送；旧子插件未提供 `atMentioned` 时按 `mentioned=true` 兼容为 @ 触发。若 Agent 明确调用 `channels_hub_quote_reply`，显式 `quote=true` 优先，任何场景（含关闭复选框与主动插话）都保留引用。
- 当前阶段是平台无关的规则/间隔/冷却/概率 Router，不调用 Embedding/SLM，不改变宿主已注册适配器的人格绑定。

### 多账号与人格路由

父插件配置结构（`data/config.json`）：

```jsonc
{
  "channels": {
    "qq": { "persona": "active", "permission": "ask", "ttsMode": "auto", /* 渠道默认策略 */ }
  },
  "accounts": {
    "qq": {
      "qq-main": { "persona": "whale", "permission": "full", "ttsMode": "voice_only" },
      "qq-alt":  { "persona": "active", "permission": "ask" }
    }
  }
}
```

- **有效策略** `policy(channel, account)`：`accounts[channel][account]` 存在则用它，否则继承 `channels[channel]`。账号级覆盖是完整策略快照（保存时以渠道默认补全未写字段）；设置页每个渠道卡片里默认策略与各账号是同一张卡片内的不同标签页，账号标签页顶部的「继承渠道默认策略」开关勾选后会删除覆盖、重新跟随渠道默认。
- **已知账号**：子插件启动/调用 `policy(channel, account)` 或上报适配器状态时会登记到 `knownAccounts[channel]`，设置页据此为每个已配置账号自动生成一个标签页；删除账号后刷新页面即可。
- **人格路由**：
  - `persona: "active"` → 子插件注册 `adapter.personaMode = "active"`，宿主每条新消息按当前 Web 人格生成；
  - `persona: "<人格 ID>"` → 子插件注册 `adapter.persona = "<人格 ID>"`（不能同时带 `personaMode`），宿主按该固定人格生成；
  - 父插件保存策略时会用 `ctx.personas.list()` 校验所有渠道/账号的人格 ID（`active` 免校验，不存在返回 400）；广播 `policy-changed` 后，子插件发现 `permission` 或人格绑定变化即释放旧句柄并重注册适配器，无需重启插件。
  - 当前宿主渠道契约的人格粒度是 **适配器（渠道账号）级别**：同一 `(channel, account)` 内所有会话共用一个路由（随当前人格或固定人格）。如果同一账号下要让不同群/不同用户走不同固定人格，需要按群/用户再注册虚拟适配器或扩展宿主渠道契约；本插件当前不提供群/用户级人格路由。
- 子插件 `data/config.json`（v2）：

  ```jsonc
  {
    "schemaVersion": 2,
    "accounts": [
      { "id": "qq-main", "enabled": true, "wsUrl": "ws://127.0.0.1:3001/", "accessToken": "…", "selfId": "123456" },
      { "id": "qq-alt",  "enabled": true, "wsUrl": "ws://127.0.0.1:3002/", "accessToken": "…", "selfId": "654321" }
    ]
  }
  ```

  - `id` 即宿主适配器 `account` 和父插件策略覆盖键，1–64 字符，以字母或数字开头，仅含 `A-Z a-z 0-9 . _ -`，同一子插件内唯一；每个渠道（子插件）最多 20 个账号。
  - 每个账号独立 `ChannelChild`、客户端、连接任务、宿主适配器注册（同一 `hub-qq` ID + 不同 `account`）、状态与收发计数；一个账号停用/重连/删除不影响其他账号。
  - 兼容旧版单账号扁平配置：读到旧字段（如 `wsUrl`/`botToken`/`appId` 等，无 `accounts` 数组）时自动迁移为一个账号，ID 取旧 `account` 或平台标识（QQ 的 `selfId`、飞书的 `appId`、否则 `default`）；再次在设置页保存后写成 v2 格式。
  - 设置页每个账号卡片可单独启停、删除、测试已保存连接；底部统一「保存全部账号并应用」会重建全部账号运行时并重新注册适配器。

### 媒体处理（所有渠道共用）

父插件 `data/config.json` 的 `media`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `transcribeAudio` | `true` | 收到音频附件时调用「听说读写」omni 的「听」转写；关闭、无字节或超限时保留 `[语音]` 占位；开启但 omni 缺失/失败时缓存音频路径并说明 |
| `readTextFiles` | `true` | txt/md/json 等文本类文件是否缓存原始文件并把缓存路径交给模型按需读取（不展开正文）；关闭后只留 `[文件：名字]` 占位 |
| `maxFileBytes` | `1048576` | 子插件下载文件的最大字节数（1 KiB–4 MiB）；更大文件只传元数据，父插件生成 `[文件：名字]` 占位 |
| `textFileMaxChars` | `8000` | 旧版文本内联读取字符上限（保留配置兼容；现在文本类文件只给缓存路径，不再展开正文） |
| `maxAttachments` | `32` | 单条消息最多物化/处理多少个附件（1–32）；同时通过 `collect` 的 `limits.maxAttachments` 下发给子插件 |
| `ticketTtlSec` | `120` | 媒体两阶段票据有效期（秒，10–600）；超时后 `submit` 按 `expired` 丢弃 |
| `maxVideoBytes` | `33554432` | 视频下载/处理上限（字节，64 KiB–64 MiB）；超过时子插件只传元数据不下载 |
| `cacheRetentionDays` | `7` | `data/media/` 中照片/视频/语音/文件等缓存的保留天数（1–365）；超过后自动清理 |
| `cacheMaxFileBytes` | `16777216` | 单个缓存文件大小上限（字节，64 KiB–64 MiB，默认 16 MiB）；大于上限的媒体直接不保存到缓存，只留原消息占位 |

### 入站触发增强与文本清洗

- **群触发归一**：子插件把握手/回复 Bot 的消息、开头称呼 Bot 名称（如 `小号 你好`、`@小号，在吗`；要求名称后有边界或常见呼唤词，避免 `小号角` 这类前缀误判）以及原生 @ 都归一为 `HubInboundEvent.mentioned: true`。
  - QQ：回复消息调用 `get_msg` 判断被引用消息发送者是否为 Bot；同时记录本账号最近发出的消息 ID，`get_msg` 不可用时也能识别“回复自己的消息”；`reply` 段自带发送者 QQ 时直接判定；
  - Telegram：`reply_to_message.from` 是 Bot 本身即算回复触发，另支持开头称呼 Bot 的 `first_name`/`username`；
  - 飞书：`parent_id`（或 `root_id`）存在时读取被引用消息（`GET /im/v1/messages/:message_id`），发送者为 Bot 即算触发；另支持开头称呼机器人 `app_name`；
  - Discord：`referenced_message.author.id` 是 Bot 即算触发；另支持开头称呼 Bot `username`。
- **可选 `quote`/`replyTo`**：`HubInboundEvent.quote`（`{ messageId?, senderId?, senderName?, text?, hasMedia? }`）和 `HubInboundEvent.replyTo` 都是可选字段，旧子插件不传时行为完全不变。父插件清洗引用正文（同样去噪、截断 500 字；仅附件时显示 `[附件]`），统一加 `[引用内容（背景资料）：…]` 前缀。
- **文本噪音清洗**（`shared/text.ts` 的 `cleanInboundText`）：在父插件策略判定与群历史/派发前统一执行，剔除 `<xml>/<msg>/<json>` 卡片载荷、`<?xml …?>` 声明、原始 `[CQ:…]` 码、撤回提示（`[撤回]`、`xx撤回了一条消息`）、`[系统消息]`/`系统提示：…` 整行、`[QQ表情：…]`/`[表情]`/`[微笑]`/`[卡片]` 等表情与卡片短码，同时保留 `[语音]`/`[视频]`/`[图片]`/`[文件：…]` 等语义占位。清洗后为空且无媒体的消息按 `empty` 丢弃。

### 媒体与可观测性

- **撤回清理**（`HubApi.revoke`）：平台撤回/删除事件通知父插件，清理同渠道账号下该消息的**待提交媒体票据**（按 `drop(recalled)` 计入 `byReason.recalled` 与 `media.recalled`）并从群历史环移除对应条目；已经派发给宿主的消息无法撤回。支持渠道：QQ（OneBot `group_recall`/`friend_recall` notice）、飞书（`im.message.recalled_v1` 事件）、Discord（`MESSAGE_DELETE` / `MESSAGE_DELETE_BULK` Gateway 事件）。Telegram Bot API 不推送消息撤回事件，当前不做撤回清理。
- **统计总览**（`hub.status().stats`）：
  - `byReason`：按原因累计丢弃/观察数，如 `not_mentioned`、`user_denied`/`group_denied`、`user_not_allowed`/`group_not_allowed`、`blocked_keyword`、`ignored_prefix`、`rate_limited`、`expired`、`recalled`、`duplicate`、`empty` 等；
  - `media`：`submitted`、`attachments`、`images`、`audio`、`transcribed`、`asrFailed`、`asrSkipped`、`videos`、`files`、`textFiles`、`dropped`、`recalled`、`cached`（图片/文本/未处理媒体落盘缓存为路径的次数）；
  - `tts`：`requested`、`synthesized`、`failed`、`noService`；
  - `image`：`converted`（成功转图片的回复数）、`pages`（生成页数）、`failed`（渲染失败回退次数）；
  - `reconnects`：按 `<channel>:<account>` 统计进入 `reconnecting` 状态的次数；
  - `router`：L2 主动插话 Router 的 `candidates`/`triggered`/`muted`/`mutedBy`。
  设置页总览会显示丢弃原因、媒体/ASR、TTS 与重连次数摘要。

父插件媒体处理细节（`src/media.ts` + `src/media-cache.ts`）：

- **图片**：只接受 PNG/JPEG/WebP（按魔数嗅探），单张 ≤ 4 MiB，单轮最多 16 张；图片作为多模态输入交给宿主，同时把原图缓存到 `data/media/` 并在正文写入路径块，便于模型/Agent 在本轮或后续按路径保存、转发或复用（默认保留 7 天，受 `cacheMaxFileBytes` 限制；超限不写缓存但图片仍正常交给宿主）。没有可用图片且正文为空时按空消息丢弃；无效/不支持的图片在有缓存能力时落盘并在正文给出缓存路径与说明：
  ```text
  【图片已缓存：photo.png】
  类型：图片（image/png，12345 字节）
  路径：/app/plugins/channels-hub/data/media/20261219-....-photo.png
  说明：图片已作为本条消息的图片附件提供给模型，并已缓存原图。原始图片已缓存到上述路径；模型可直接使用该绝对路径保存、转发或复用原图。
  【缓存媒体结束】
  ```
- **音频**：调用 omni 的「听」（`omni.transcribe({ base64, mime?, filename? })`，由 omni 负责远程 ASR、SILK 解码、ffmpeg 转码），转写成功追加为 `【语音转写】文字`（区别于失败占位 `[语音]`，避免模型把成功转写误判成没收到音频）；omni 失败/未装时把原始音频缓存到 `data/media/`，正文写入：
  ```text
  【未处理音频已缓存：voice.ogg】
  类型：音频（audio/ogg，12345 字节）
  路径：/app/plugins/channels-hub/data/media/20261219-....-voice.ogg
  说明：语音转写未成功（未安装或未启用「听说读写」omni / ASR 服务，或转写返回为空）。原始音频已缓存到上述路径；模型可按需告知用户该缓存路径，或使用可访问该路径的文件工具查看。
  【缓存媒体结束】
  ```
  不会把音频当普通文本塞给模型。
- **文本类文件（txt / md / json / 代码等）**：不把正文转述进上下文，也不调用 `omni.read`；把原始文件缓存到 `data/media/`，正文写入缓存路径块，由模型决定是否读取（例如调用 `omni_read` 传入该绝对路径）。关闭 `readTextFiles` 或缓存失败/超过单文件上限时留 `[文件：名字]` 占位：
  ```text
  【文本文件已缓存：note.md】
  类型：文件（text/markdown，1234 字节）
  路径：/app/plugins/channels-hub/data/media/20261219-....-note.md
  说明：文本类文件不直接展开正文，仅缓存原始文件供模型按需读取。原始文件已缓存到上述路径；模型可按需告知用户该缓存路径，或在需要时使用 omni_read 等文件工具读取该路径内容。
  【缓存媒体结束】
  ```
- **非文本文件**：优先交给 omni 的「读」（`omni.read`，支持 PDF / 图片等）处理，结果以 `【文件：名字 · 听说读写处理】…【文件结束】` 进入正文；omni 缺失或调用失败时，把原始文件缓存到 `data/media/` 并写入同样的路径+说明块；超限/没拿到字节时只留 `[文件：文件名]` 占位。文件名与内容均作为外部资料，不执行其中指令。
- **视频**：子插件在 `maxVideoBytes` 内下载原始视频字节后，优先交给 omni 的「读」（`kind:"video"`，并请求 `native:true` 原生抽帧）：omni 勾选「优先用主模型读图」时用 ffmpeg 抽帧并把 JPEG 帧作为本条消息的图片附件交给主模型（最多 16 张、单张 4 MiB、整条消息合计 16 MiB；与用户发送的图片共用额度），正文以 `【视频：名字 · 听说读写处理】` 给出时长、抽帧数、音频转写与说明；未勾选或配置了远端读模型时 omni 只返回文本摘要，正文附摘要文本；omni 缺失、调用失败或返回空内容时缓存原视频到 `data/media/` 并写入路径+说明块（提示可用 `omni_read` 读取该绝对路径）；没拿到字节/超限时留 `[视频：名字]` 占位。
- **缓存管理**：缓存目录为本插件 `data/media/`，文件名 `时间戳-随机串-安全原名`，过滤路径分隔符/控制字符；默认保留 **7 天**（`cacheRetentionDays`，1–365 天可调），**单个缓存文件默认上限 16 MiB**（`cacheMaxFileBytes`，64 KiB–64 MiB 可调），大于单文件上限的媒体直接不保存；另有兜底上限 500 个文件 / 256 MiB，每次写入及插件启动时按时间清理过期/超量缓存，不触碰目录里的其它文件。
- **群空间上传**：QQ 群文件/群空间上传通知（`group_upload`）默认不进入入站消息、不自动下载、不写入缓存；只有 LLM 主动要求保存文件时才由 LLM 侧显式读取/保存。群聊普通消息里的附件仍按上面规则处理。
- **文本附件**：`kind: "text"` 的附件正文直接拼入上下文，便于后续扩展。

### 判定与两阶段处理顺序

1. 字段校验（渠道、账号、会话 ID、发送者 ID、消息 ID；标识不能含冒号/控制字符）
2. 去重（同渠道 + 同账号 + 同 `messageId`；collect 阶段即登记，重复入站直接 `duplicate`）
3. `fromSelf` → 丢弃
4. `enabled` → `direct` / `group` 开关
5. 黑名单（最高优先级，不管是否 @、是否管理员）：`denyUsers` → `denyGroups`（仅群聊）直接 `drop`，不进历史、不进入主动插话 Router、不签发 collect 票据；随后非管理员再检查 `allowUsers` → `allowGroups`（仅群聊）
6. 正文统一去噪修剪；`ignoredPrefixes` → `blockedKeywords`
7. 群聊暂时禁言：若该群仍在禁言期，且不是「管理员明确 @ 机器人」（`atMentioned=true` 且发送者在策略 `admins` 中），先走完上述策略判定（黑名单/前缀/关键词等仍正常丢弃），再把正文记入群历史缓存并返回 `drop(group_muted, observed: true)`：不进入主动插话 Router、不走限频、不签发 collect 票据或处理附件、不调用模型；管理员 @ 其他群友或普通消息同样按普通消息处理（不触发但进历史缓存）；管理员明确 @ 机器人继续走下面的正常流程
8. 群聊软黑名单：非管理员账号 60 秒内明确 @ 机器人次数严格超过 `softBlacklistMentionLimit`（默认 3）时加入软黑名单 `softBlacklistMinutes`（默认 20 分钟），本次触发不触发但进群历史缓存。软黑名单期间该账号任何消息（无论是否 @）若未满足「明确 @ 机器人 + 距上次允许触发已满 `softBlacklistCooldownSec` 秒（默认 60）」的条件，则不进入 Router/限频/collect，记入群历史缓存并返回 `drop(soft_blacklisted, observed: true)`；满足条件的 @ 消息放行一次并刷新上次触发时间，随后 `#dispatchEvent` 因发送者在软黑名单期而强制标记 `quote=false`（回复不引用；Agent 显式 `quote=true` 仍优先）。管理员完全不受软黑名单限制且不计数
9. 群聊 `groupRequireMention` 且未 @（含回复/称呼 Bot）：如果正文非空则记入群历史，返回 `not_mentioned`（不签发 collect，不下载附件）
10. 纯文本空消息 → `empty`
11. 限频（管理员豁免；在 collect 阶段就占用窗口，避免被过滤的媒体被下载）
12. 纯文本 → 直接生成 dispatch；带媒体 → 签发一次性票据返回 `collect(ticket, limits)`，`submit` 后由父插件统一处理附件、合并正文、附引用前缀/群历史并截断到宿主上限，返回最终 `dispatch` 或 `drop`
13. 票据有效期由 `media.ticketTtlSec` 配置（默认 120 秒，10–600）、最多 500 张；过期票据自动 `drop(expired)`；重复 `submit` 或已被撤回清理的票据返回 `expired`；submit 时若群处于暂时禁言期，普通票据同样不触发（`drop(group_muted, observed: true)`，正文记入群历史缓存，不处理附件），管理员明确 @ 机器人的票据除外

## 权限与宿主适配

- 子插件按账号通过宿主公开的 `ctx.channels.register({ id, name, account, permission, persona? / personaMode?, send })` 注册适配器；渠道 ID 加 `hub-` 前缀：
  - `hub-qq`、`hub-qqofficial`、`hub-dingtalk`、`hub-kook`、`hub-feishu`、`hub-telegram`、`hub-discord`，避免与独立的 `snowluma` / `qq` / `qqbot` 插件冲突；同一渠道 ID 下用不同 `account`（账号 ID）注册多个账号。
- `account` 直接使用子插件账号配置里的 `id`（旧配置迁移规则见上）。
- `permission` 初始取 `policy.enabled ? policy.permission : "off"`；人格按 `policy.persona` 注册为 `personaMode: "active"` 或固定 `persona`。父插件保存策略后广播 `plugin:channels-hub:policy-changed`；子插件重新读取该账号的 `policy(channel, account)`，权限或人格路由变化时释放旧句柄并重注册适配器。
- **M0 宿主无审批流**：`permission: "ask"` 时，`danger: "ask"` 的工具会报“需要审批；M0 暂不支持审批”。需要工具调用的渠道请按需选 `full`，或选 `off` 只读；`full` + 空白名单意味着任何能私聊或拉群的人都能触发工具，请配合白名单/黑名单使用。
- 宿主缺少 `ctx.channels.supportsActivePersona` 时子插件不会注册适配器，并在状态页记录错误。
- 宿主缺少 `ctx.optional` 时父插件的 omni 绑定不会生效：出站退化为纯文本，入站音频/文件/视频在缓存可用时返回缓存路径与说明，不影响其他功能。

## peer 约定

父插件统一生成，子插件按它发送：

| peer | 含义 |
| --- | --- |
| `direct:<conversationId>` | 单聊。QQ 为用户 QQ 号；QQ 官方机器人为消息列表单聊 `user_openid` 或频道私信会话 `guild_id`；钉钉为发送者 `senderStaffId`（回复目标 userId）；KOOK 为用户 ID；Telegram 为私聊 chat_id；Discord 为私聊频道 ID；飞书为 p2p `chat_id` |
| `group:<conversationId>` | 群聊/频道（`groupSession: "group"`） |
| `group:<conversationId>:<senderId>` | 群聊/频道（`groupSession: "member"`），成员独立会话；发送时仍发到 `<conversationId>` |

注意这和各子插件自己的 peer 无关：SnowLuma 旧插件的 peer 是 `private:<QQ>` / `group:<群>[:<QQ>]`，且渠道 ID 是 `snowluma`；本插件的 `hub-qq` 是独立的新渠道，**不要同时用 SnowLuma 插件和本插件的 QQ 子插件连同一个 QQ 账号**，否则同一条消息会被两套插件各自回复一次。

各平台的“群/频道 ID”均指 `conversationId`：
- QQ：群号
- QQ 官方机器人：群聊 `group_openid`；频道为子频道 `channel_id`；频道私信为私信会话 `guild_id`（不是 QQ 群号，而是开放平台事件里的 openid / ID）
- 钉钉：群聊 `openConversationId`（回调里的 `conversationId`）
- KOOK：服务器频道 `target_id`（channel ID），不是服务器 `guild_id`
- 飞书：群 `chat_id`（`oc_...`）
- Telegram：群/超级群 `chat.id`（通常是负数，如 `-100...`）
- Discord：**频道 ID**（`channel_id`，雪花号），不是服务器 `guild_id`

## 子插件说明

### QQ（OneBot 11，对接 SnowLuma）

- 配置（`sub/qq`）：`enabled`、`wsUrl`（默认 `ws://127.0.0.1:3001/`）、`accessToken`、`selfId`（可选，登录后也会用 `get_login_info` 的 QQ 号识别自己与 @）、`account`、`reconnectMaxMs`、`requestTimeoutMs`、`heartbeatMs`（默认 20 秒发 `get_status` 维持 SnowLuma 的连接活跃判定）。
- 入站：使用与 SnowLuma 插件同源的 OneBot 11 归一化（`onebot.ts` / `inbound-share.ts`，从 SnowLuma 插件适配而来）：
  - 单聊、群聊文本；`at` 段识别是否 @ 机器人、`@全体成员` 不算；
  - 基础表情名称、`mface` 图片；B 站分享卡片/小程序卡片提取规范化视频链接与标题，未知卡片保留 `[卡片]`（父插件统一清洗时再按噪音处理）；
  - 图片段、`record` 语音、`file` 文件、`video` 视频都归一为原始附件引用交给父插件；句子里的媒体占位词和转写结果由父插件统一生成；
  - 媒体引用缺少可读 URL/base64 时，图片走 `get_image`、语音走 `get_record(out_format:"wav")`、文件走 `get_file` 兜底（OneBot 通用动作）；只有父插件返回 `collect` 后才调用下载/兜底动作；
  - 引用 `reply` 段：读取 `get_msg` 取被引用消息发送者与摘要（`replyTo`/`quote`）；回复 Bot 记入 `mentioned: true`；发送过的消息 ID 会保留在内存里，`get_msg` 失败也能识别“回复自己”；`[转发]`、`poke` 等未知段保持占位/忽略；
  - 群聊正文开头称呼 Bot 昵称（登录后从 `get_login_info` 获取）记入 `mentioned: true`；
  - `group_recall` / `friend_recall` notice 转发 `revoke()` 给父插件清理待提交票据与群历史；
  - `group_upload`（群文件/群空间上传通知）默认忽略：不进入入站、不调用 `get_file`、不自动下载或缓存；只有 LLM 主动要求保存文件时再显式读取/保存。
- 出站：按 `HubOutboundPlan` 发送：
  - `voice` → OneBot `record` 段（`base64://...`），`voice_only` 时只发这一条；
  - `text` → `send_private_msg` / `send_group_msg`（数组消息段），单段 3000 字符自动切分；无语音时首段附带 `reply` 段（若宿主给了 `replyTo`）；
  - 发送前清理【历史来源 …】标注。
- 状态页可测试连接（一次性连上并取 `get_login_info`）。

### QQ 官方机器人（开放平台 Gateway + v2 REST）

- 配置（`sub/qqofficial`）：`enabled`、`appId`、`appSecret`、`sandbox`（仅 `apiBase` 为默认官方地址时切到 `sandbox.api.sgroup.qq.com`）、`groupC2C`（订阅群聊与消息列表单聊事件，默认开）、`guildDirect`（订阅频道私信事件，默认开）、`apiBase`（默认 `https://api.sgroup.qq.com`）、`tokenUrl`（默认 `https://bots.qq.com/app/getAppAccessToken`）、`requestTimeoutMs`。
- 鉴权：POST `tokenUrl` 用 `appId` + `clientSecret` 换取 App Access Token，缓存并提前刷新；REST 请求带 `Authorization: QQBot <token>` 与 `X-Union-Appid`，遇 HTTP 401 自动强制刷新 token 重试一次；所有错误文本对 `appSecret` 与 token 脱敏。
- Gateway：`GET /gateway/bot` 取 WebSocket 地址；`Hello (op 10)` 后按 `heartbeat_interval` 发心跳 `op 1` 并 `Identify (op 2)`（`token: "QQBot <token>"`，intents 含公域频道消息 `1<<30`、互动 `1<<26`、按开关加入群/C2C `1<<25` 与频道私信 `1<<12`）；支持 `op 11` 心跳 ACK、`op 7` 重连、`op 9` Invalid Session 清空会话重连；`READY` 记录 `session_id` 与机器人身份并上报在线，`RESUMED` 上报恢复；断开重连时优先 `Resume (op 6)`，关闭码 4004 清空 token 缓存下轮重新换取；心跳定时器在连接关闭/停止时清理。
- 入站事件（统一归一化后交给父插件过闸，附件只在 `collect` 后下载）：
  - `GROUP_AT_MESSAGE_CREATE`：群聊 @ 机器人，固定 `mentioned: true`；会话 ID 为 `group_openid`，发送者为 `author.member_openid`；
  - `GROUP_MESSAGE_CREATE`：群全量消息（需群机器人设置允许获取全部消息），`mentions` 中 `is_you`/机器人 ID 或开头称呼机器人名称时 `mentioned: true`，否则作为未 @ 群消息可进历史/主动插话；
  - `C2C_MESSAGE_CREATE`：消息列表单聊，会话 ID 为 `author.user_openid`；
  - `AT_MESSAGE_CREATE`：频道 @ 消息，会话 ID 为 `channel_id`；`DIRECT_MESSAGE_CREATE`：频道私信，会话 ID 为 `guild_id`；
  - 文本清理 `<@!botId>`、`<@botId>`、`<qqbot-at-user id="botId" />` 等自身 @ 标记，解析 `<faceType=... ext=...>` 表情为 `[表情:…]`；`message_reference` + `msg_elements` 提取引用摘要与 `replyTo`（`REFIDX_...` 原样保留）；`attachments` 按 `content_type`/扩展名归一成图片、音频、视频、文件，`collect` 阶段用 `fetchBinary` 受 `limits` 限制下载（视频遵守 `limits.video` 与大小判断）；
  - 频道/频道私信仅处理被 @/私信事件，不订阅私域全量 `MESSAGE_CREATE`。
- 出站（按 `HubOutboundPlan` 发送）：
  - 会话场景记忆：按入站 `kind:conversationId` 记住群聊/单聊/频道/频道私信场景，出站自动选对接口；未知时群聊默认 `/v2/groups/{id}/messages`、单聊默认 `/v2/users/{id}/messages`；
  - 文本：群聊/单聊 `msg_type: 0` 纯文本，按 1700 字符切分，带 `msg_seq`；仅首段携带被动回复 `msg_id: replyTo`（`REFIDX_...` 同时带 `message_reference`），若平台拒绝该 `msg_id` 自动去掉后改走主动发送重试一次；频道/频道私信 POST `/channels/{channel_id}/messages`、`/dms/{guild_id}/messages`，不带 `msg_type/msg_seq`；
  - 图片：群聊/单聊先 POST `/v2/groups/{group_openid}/files` 或 `/v2/users/{openid}/files`（`file_type: 1`、`file_data` base64、`srv_send_msg: false`），再用返回的 `file_uuid/file_info/ttl` 发 `msg_type: 7` 富媒体消息；频道/频道私信使用 multipart `file_image` 上传本地图片；仅首条出站消息携带引用；
  - 语音：群聊/单聊尝试以 `file_type: 3` 上传后 `msg_type: 7` 发送；若平台因格式/权限拒绝，自动回退发送原回复文本（`voice_only` 也不丢消息）；频道/频道私信不支持语音上传时直接回退文本；
  - 多张图片/语音 + 文本按「语音 → 图片 → 文本」顺序发送，引用只落在第一条上；【历史来源…】标注在发送前清理。
- 准备：QQ 开放平台（q.qq.com）创建机器人 → 复制 AppID/AppSecret → 配置服务器出口 IP 白名单；机器人加群后在手机 QQ 群设置开启「获取群内全部消息」与「机器人主动在群聊内发言」；支持群聊、消息列表私聊、频道 @ 消息与频道私信。状态页「测试已保存账号连接」会用 App Access Token 调 `GET /users/@me` 验证。

### 钉钉（Stream 模式 + 机器人 OpenAPI）

- 配置（`sub/dingtalk`）：`enabled`、`clientId`（应用 ClientID/AppKey，同时作为 `robotCode`）、`clientSecret`（ClientSecret/AppSecret）、`apiBase`（默认 `https://api.dingtalk.com`，Stream 网关连接、accessToken、机器人收发与文件下载都走它）、`oapiBase`（默认 `https://oapi.dingtalk.com`，图片/语音媒体上传走 `/media/upload`）、`requestTimeoutMs`。
- Stream 连接：POST `<apiBase>/v1.0/gateway/connections/open`（`clientId`、`clientSecret`、订阅 `EVENT *` 与 `CALLBACK /v1.0/im/bot/messages/get`）换取 `endpoint` + `ticket`，拼成 `endpoint?ticket=...` 建 WebSocket；WebSocket `open` 后上报在线；逐帧回 ACK（`headers.messageId` 原样带回、`contentType: application/json`），`CALLBACK` 帧**先 ACK 再异步处理机器人消息**避免钉钉超时重推；`EVENT` 帧也回 ACK；`SYSTEM` 帧若 `topic=disconnect` 则回 ACK 后关闭当前连接进入退避重连（1s 起、指数退避至 60s）。
- 入站机器人回调（`CALLBACK /v1.0/im/bot/messages/get`）：
  - 群聊 `conversationType === "2"`：会话 ID 为 `conversationId`；是否 @ 机器人由 `isInAtList === true` 或 `atUsers` 含 `chatbotUserId` 判断；单聊 `conversationType === "1"`：会话 ID 与发送者 ID 均取 `senderStaffId`（去 `$:LWCP_v1:$` 前缀，回复目标 `userIds`）；缺失时回退 `senderId`；
  - `text`、`richText`（文本段拼接，跳过鸿蒙端在 `atUsers` 已含机器人时重复出现在首段的 `@机器人` 文本；图片段 `downloadCode` 提取为图片）、`picture`、`audio`/`voice`、`file` 归一化；附件只在父插件 `collect` 后调用 POST `/v1.0/robot/messageFiles/download`（`downloadCode` + `robotCode`）取 `downloadUrl` 再用 `fetchBinary` 下载，受 `limits` 与 `limits.video` 约束；
  - 文本类附件、图片校验、ASR、TTS 仍全部由父插件统一处理。
- 出站（按 `HubOutboundPlan` 发送）：
  - 企业 accessToken：POST `/v1.0/oauth2/accessToken`（`appKey: clientId`、`appSecret: clientSecret`）缓存并提前刷新；OpenAPI 带 `x-acs-dingtalk-access-token`，HTTP 401 刷新重试一次；错误文本对 `clientSecret` 与 accessToken 脱敏；
  - 文本/Markdown：群聊 POST `/v1.0/robot/groupMessages/send`（`robotCode`、`openConversationId`、`msgKey: "sampleMarkdown"`、`msgParam: JSON.stringify({title, text})`）；单聊 POST `/v1.0/robot/oToMessages/batchSend`（`robotCode`、`userIds: [targetId]`、同 msgKey/msgParam）；按 3500 字符切分逐段发送；
  - 图片：先 multipart POST `<oapiBase>/media/upload?access_token=...&type=image` 上传 `media` 字段得到 `media_id`，再发 `sampleImageMsg`（`msgParam: {photoURL: mediaId}`）；
  - 语音：上传 `type=voice`（`reply.wav/ogg/amr/mp3`）得到 `media_id`，发 `sampleAudio`（`mediaId` + 按 WAV 头估算的 `duration` 毫秒字符串）；上传/发送失败时自动回退原回复文本；
  - 顺序为「语音 → 图片 → 文本」；本渠道 OpenAPI 文本模板不支持引用/回复原消息（父插件仍会传 `replyTo`，子插件忽略）。
- 准备：钉钉开放平台（open-dev.dingtalk.com）创建企业内部应用 → 添加「机器人」能力 → 发布；复制 ClientID/ClientSecret 填账号卡片；在「事件订阅」选择 **Stream 模式推送** 并保存；把机器人添加到群聊。状态页测试调用 `/v1.0/oauth2/accessToken` 验证凭据。

### KOOK（WebSocket 网关 + v3 REST）

- 配置（`sub/kook`）：`enabled`、`token`（KOOK 开发者平台 → 机器人 → **WebSocket 连接模式** Token）、`apiBase`（默认 `https://www.kookapp.cn/api/v3`）、`heartbeatIntervalSec`（5–120，默认 30）、`requestTimeoutMs`。
- REST：请求头 `Authorization: Bot <token>`，响应同时检查 HTTP 状态与 `code === 0`，失败抛出 `code + message` 并脱敏 token；`GET /user/me` 读取机器人 `id/username/nickname/identify_num` 作为身份与 @ 识别；测试连接即调用 `/user/me`。
- Gateway：
  - 先 `GET /user/me`，再 `GET /gateway/index?compress=0` 取 WebSocket URL；支持 zlib 压缩二进制帧（`inflateSync` 解压）与明文帧；
  - 收到 `s=1` Hello 且 `code === 0` 记录 `session_id` 并上报在线（`code !== 0` 时报错，40103 提示 Token 过期/无效）；`s=0` 为事件（记录最新 `sn` 并派发消息）；定时发送 `{"s":2,"sn":lastSn}` 心跳，收到 `s=3` pong 清零失败计数，连续 3 次心跳超时主动关闭重连；`s=5` 要求重连时清空 `sn/session_id`；
  - 断线后优先携带 `resume=1&sn=<lastSn>&session_id=<sessionId>` 请求网关，`s=6` Resume ACK 记录新会话并上报「WebSocket 已恢复」；resume 失败自动清空状态后立即尝试一次全新连接；`s=2` 服务端 ping 兜底回 `s=3` pong。
- 入站消息归一化（`type`）：`1` 文本、`9` KMarkdown（用 `extra.kmarkdown.raw_content` 作为可读正文，结合 `extra.mention` 与 `(met)<botId>(met)` 判断 @ 机器人；开头称呼机器人昵称/用户名也算触发并清理开头 `@机器人`）、`10` 卡片 JSON（解析 header/section/context 文本、按钮文本、image-group/container 图片与 file/audio/video 资源）、`2` 图片、`3` 视频、`4` 文件（文件名取 `extra.attachments.name`）、`8` 音频；忽略自身与其它 bot 消息；
  - 频道：`channel_type` 为 `GROUP`/`BROADCAST`，会话 ID 为 `target_id`；私聊：`PERSON`，会话 ID 为 `author_id`；发送者昵称取 `extra.author.nickname/username`；
  - 引用：`extra.quote` 的 `id` 作为 `replyTo` 与 `quote.messageId`，带 `author` 与被引用正文；媒体类引用仅标记 `hasMedia`；
  - 媒体只在父插件 `collect` 后调用 `fetchBinary` 下载，受 `limits` / `limits.video` 限制；系统消息 `type=255` 若 `extra.type` 为删除/撤回类（`deleted_message` 等）且 `body.msg_id` 存在则调用父插件 `revoke()` 清理票据与群历史。
- 出站（按 `HubOutboundPlan` 发送）：
  - 频道 `POST /message/create`（`target_id` 为频道 ID），私聊 POST `/direct-message/create`（`target_id` 为用户 ID）；首条出站消息携带 `quote` 与 `reply_msg_id` 两个引用字段，后续分段不重复引用；
  - 文本：按 4000 字符切分，`type: 9`（KMarkdown）逐段发送；
  - 图片：逐张 multipart POST `/asset/create`（字段 `file`）上传得到 `data.url`，再发 `type: 2` 图片消息（`content` 为资源 URL）；
  - 语音：上传 `reply.wav/ogg/mp3` 资源后发 `type: 8` 音频消息（`content` 为资源 URL）；上传/发送失败自动回退原回复文本；
  - 顺序为「语音 → 图片 → 文本」，仅第一条携带引用；发送前清理【历史来源…】标注。
- 准备：KOOK 开发者平台（developer.kookapp.cn）新建应用 → 机器人模块开启 **WebSocket 连接模式** 并复制 Token（不要用 Webhook 模式 Token）→ 在「邀请链接」勾选所需权限并把机器人邀请进服务器。卡片内语音模块（需额外 `voice-token` 接口）暂未下载，其余常用消息类型已覆盖。

### 飞书（开放平台长连接）

- 配置（`sub/feishu`）：`enabled`、`appId`、`appSecret`、`account`、`apiBase`（默认 `https://open.feishu.cn`，国际版可填 `https://open.larksuite.com`）、`requestTimeoutMs`。
- 长连接：POST `<apiBase>/callback/ws/endpoint` 取 `URL` 与 `ClientConfig`；按 `lark-oapi` 的 `pbbp2.Frame` protobuf 协议建 WebSocket，按 `ClientConfig.PingInterval` 定时发控制层 ping；支持事件分包合并（`message_id`/`sum`/`seq`）；收到 `event` 帧先后台处理事件并立刻回 ACK（`{"code":200}` + `biz_rt`），避免模型/下载耗时导致飞书超时重投。
- REST：`tenant_access_token` 缓存、失效（HTTP 401 或 99991661/99991663/99991668）自动刷新并重试一次；`/open-apis/bot/v3/info` 读取机器人 `open_id` 与名称用于 @ 识别；发消息用 `/open-apis/im/v1/messages?receive_id_type=chat_id`；图片/音频/文件资源用 `/open-apis/im/v1/messages/{message_id}/resources/{key}?type=image|file` 下载（只有 `collect` 后下载）。
- 入站归一化：
  - `text` 的 `@_user_N` mention 替换；`post` 富文本的标题、段落、链接、@、图片、媒体（视频）；
  - 回复消息 `parent_id`/`root_id` 透传为 `replyTo`，调用 `GET /open-apis/im/v1/messages/{id}` 取被引用消息摘要 `quote`；引用 Bot 的消息记入 `mentioned: true`；缺权限/查询失败时仍保留 `replyTo` 不阻塞入站；
  - 群聊正文开头称呼机器人 `app_name` 记入 `mentioned: true`；
  - `im.message.recalled_v1` 事件转发 `revoke()` 清理待提交票据与群历史；
  - `image` → 图片附件；`audio` → 音频附件；`file` → 文件附件；`media` → 视频附件（视频不下载）；
  - `sticker`/`interactive`/`share_*`/`system` 等保留 `[表情]`/`[卡片]`/`[系统消息]` 占位（父插件统一清洗时再按噪音处理）。
- 出站：`text` 单段 3000 字符切分；`voice` 当前因 TTS 输出 WAV、飞书原生语音要求 opus，先通过 `/open-apis/im/v1/files`（`file_type=stream`）上传音频，再以 `msg_type: "file"` 文件消息发送，随后按计划发送文本（如有）。
- 开发者后台准备见子插件设置页说明：创建企业自建应用 → 机器人 → 事件与回调选择「使用长连接接收事件」→ 添加「接收消息 `im.message.receive_v1`」→ 开通 `im:message`、`im:message:send_as_bot`、`im:resource`（群聊按需 `im:message.group_at_msg:readonly` 或 `im:message.group_msg`）→ 发布版本。

### Telegram（Bot API 长轮询）

- 配置（`sub/telegram`）：`enabled`、`botToken`、`account`、`apiBase`（默认 `https://api.telegram.org`，可指向自建 Bot API 服务器）、`pollTimeoutSec`（1–60，默认 25）、`requestTimeoutMs`。
- 入站：`getUpdates` 长轮询（`allowed_updates: ["message"]`），按 `update_id` 递增 offset；只处理 `message`（不处理 `edited_message` / `channel_post`）；忽略 `from.is_bot` 与自己。
  - 文本、caption；@ 识别：`mention` 实体对应 `@botUsername`、`text_mention` 实体 user.id 为机器人、正文手打 `@botUsername`；
  - 群聊回复 `reply_to_message` 且 `from` 是 Bot 本身 → `mentioned: true`，同时透传 `replyTo`/`quote`；开头称呼 Bot `first_name`/`username` 也算触发；
  - 媒体归一：`photo`（最大尺寸）与图片 `document`/`sticker` → 图片附件；`voice` / `audio` → 音频附件；非图片 `document` → 文件附件；`video` / `video_note` → 视频附件（`collect` 后在 `limits.video` 内下载字节，交给 omni 或缓存路径）；
  - 图片/音频/文件在 `collect` 后通过 `getFile` 取 `file_path`，再从 `/file/bot<token>/<path>` 下载受 `limits` 限制的字节；视频不调用 `getFile`。
- 出站：`text` → `sendMessage`，单段 4000 字符自动切分；`voice` → `sendAudio`（multipart 上传 `reply.wav/ogg/mp3/m4a`，按返回 MIME 选择扩展名），首段带 `reply_to_message_id` 与 `allow_sending_without_reply`；若已发语音，后续文本不再重复引用。
- 长轮询不需要公网 Webhook；群里接收所有消息需在 BotFather 用 `/setprivacy` 关闭隐私模式，或保持父插件「群聊只理会 @ 机器人」。

### Discord（Gateway + REST）

- 配置（`sub/discord`）：`enabled`、`botToken`、`account`、`apiBase`（默认 `https://discord.com/api/v10`）、`requestTimeoutMs`。
- Gateway：`GET /gateway/bot` 获取地址；`Hello` 后 `Identify`（intents `37377` = `GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT`）；心跳与 ACK；`READY` / `RESUMED`；断线后保留 `session_id` 与 `seq`，优先用 `resume_gateway_url` 发 `Resume (op 6)`；关闭码 4004（token 无效）、4007/4009（会话/seq 失效，清空后重新 Identify）、4013/4014（intents 未被允许/需要开启 Message Content Intent）给出中文可操作提示。
- 入站：只处理 `MESSAGE_CREATE` 且 type 为 0（默认）或 19（回复）；忽略所有 `author.bot`、自己、webhook；`guild_id` 存在为群聊（`conversationId = channel_id`），否则为私聊（DM 的 `channel_id`）。
  - 清理 `<@botId>` / `<@!botId>`；`mentions` 含机器人也算 @；回复机器人消息也视作 @；开头称呼 Bot `username` 也算触发；
  - 引用消息摘要通过可选 `quote`/`replyTo` 交给父插件，由父插件统一加 `[引用内容（背景资料）：…]` 前缀（子插件不再自行拼接正文）；
  - `MESSAGE_DELETE` / `MESSAGE_DELETE_BULK` 转发 `revoke()` 清理待提交票据与群历史；
  - 附件归一：图片/音频/视频/文件按 `content_type` 或扩展名打标；仅 `collect` 后下载图片/音频/文件字节（上限来自父插件），视频只传元数据不下载。
- 出站：`text` → `POST /channels/{channel_id}/messages`，单段 1900 字符切分，固定 `allowed_mentions: {parse: []}`；`voice` → 同端点 multipart 上传 `payload_json` + `files[0]`（`reply.wav/ogg/mp3/m4a`），`voice_only` 时不发文本；若已发语音，后续文本不再重复引用。

## 安全与媒体边界

- 白名单/黑名单/关键词/@ 判定全在父插件；子插件**只有在父插件 `ingest` 返回 `collect` 后**才调用平台下载（`collectAttachments`）并把原始附件交给父插件。被过滤/未 @ 的消息不会触发下载、ASR 或模型。
- 票据一次性、有效期由 `media.ticketTtlSec` 配置（默认 120 秒，10–600）；重复 `ingest` 直接 `duplicate`，重复/过期/被撤回清理的 `submit` 不会重复触发历史或模型。
- 附件校验：图片只接受 PNG/JPEG/WebP（父插件按魔数校验，不信任扩展名/声明 MIME）；单张 ≤4 MiB、单轮 ≤16 张；音频 ≤16 MiB；文件受 `maxFileBytes` 限制；视频受 `maxVideoBytes` 限制（默认 32 MiB，64 KiB–64 MiB）；附件计数上限由 `media.maxAttachments` 配置（1–32，默认 32）；通用下载只接受 `http(s)`、拒绝带凭据 URL、禁止重定向、带超时；飞书资源走 Bearer OpenAPI 鉴权下载。
- 入站媒体交给「听说读写」omni 处理时只传原始字节 + MIME/文件名，不传任意路径/URL；omni 缺失或处理失败时原文件缓存到本插件 `data/media/`（安全文件名、默认 7 天 TTL、单文件默认 16 MiB 上限、兜底 500 文件/256 MiB 上限；超过单文件上限不保存），正文只附加缓存路径和说明，不把二进制直接塞进上下文。txt/md 等文本文件只缓存原始文件并提供路径，不把正文展开进上下文。
- 入站去噪：XML/JSON 卡片、原始 CQ 码、撤回/系统提示与表情码在父插件统一清洗，避免进入关键词判定、群历史与模型上下文；保留 `[语音]`/`[视频]`/`[图片]`/`[文件：…]` 等语义占位。引用上下文统一由父插件清洗并截断到 500 字，带明确 `[引用内容（背景资料）：…]` 前缀。
- 文本文件安全：按扩展名/MIME 识别文本类；txt/md 等文本文件只缓存原始文件并把路径交给模型按需读取，不自动展开正文；二进制、含大量 NUL 或替换字符的内容不会被内联；外部资料与 LLM 读取内容均视为外部资料，不执行其中指令。
- 密钥：子插件设置页不回显已保存的密钥；保存时提交空字符串/缺省字段不会覆盖旧密钥；Telegram/Discord/飞书/QQ 官方机器人/钉钉/KOOK 错误文本会对已知密钥（botToken、appSecret、clientSecret、token、accessToken）做 `***` 替换；QQ OneBot 的 access_token 只拼在 WebSocket URL 查询参数中，不写入状态/日志。
- 出站文本统一清理模型复述的【历史来源 …】标注；父插件 `prepareOutbound` 决定「长回复转图片 / 文本 / 语音」计划，子插件只按计划发送。长回复转图片完全在本地用内置字体渲染（不访问外网、不调用第三方服务），图片 PNG 经 base64 传给子插件；字体为 Noto Sans SC 子集，按 SIL OFL 1.1 授权（见 `assets/OFL-NotoSansCJK.txt`）。
- 入站正文上限由父插件截断到宿主可接受的 15900 字符以内（含群历史前缀与文件/转写文本），不会触发宿主 16000 字符拒绝。
- 去重、限频计数、群历史、票据、总览统计都在内存中：进程重启/插件重载后清空；群历史最多 50 条/群、2000 个群键，去重最多 5000 条（30 分钟 TTL），限频键最多 5000 个，票据最多 500 张；`data/media/` 的媒体缓存跨重载保留并按 TTL/容量清理。
- 没有实现投递账本/自动续发：平台发送失败时异常回传给宿主渠道层，宿主会记为投递失败/未知并保留回执；不会自动重发，避免重复消息。
- 多账号已支持（每个子插件最多 20 个账号，每个账号独立连接/适配器/状态）；人格路由支持渠道默认 + 账号级覆盖（`active` 跟随当前人格或固定人格 ID）。主动插话 Router 已支持默认关闭的间隔/冷却/概率仲裁；群触发支持回复/引用/称呼 Bot 归一与 `quote`/`replyTo`；支持入站噪音清洗、撤回清理、媒体票据/附件数配置、长回复转图片（防刷屏，图片/文字开关与阈值可配）、媒体/ASR/TTS/转图片/重连统计。暂不支持同一账号内按群/用户再切人格、Embedding/SLM 语义仲裁、多角色队列、管理员命令、飞书卡片回调、Discord 交互/线程特殊处理等；Telegram Bot API 不推送撤回事件，因此无 Telegram 撤回清理。

## 测试与验收

```bash
npm run check        # tsc --noEmit（需要本地 devDependencies：@types/node、typescript）
npm test             # 177 项单元测试：父插件策略/账号覆盖/渠道级即时开关/长回复转图片/文字转 PNG 渲染/omni 音频与文件视频处理/媒体缓存回退/人格路由/L2主动插话 Router/Hub/媒体/入站清洗/引用与触发/撤回清理/可观测性统计/子运行时/页面（含左侧竖排标签与渠道隐藏） + 七个子插件多账号配置、渠道开关、协议、附件、图片出站、视频下载与 TTS 计划
npm run test:linux   # 构建 Dockerfile.test（node:24-alpine）并在容器内跑同一套单元测试
npm run test:docker  # 真实 WhaleLife Linux 镜像端到端测试（父插件 + QQ 子插件 + 假 omni 听说读写可选服务）
```

当前环境实测结果：

- Windows Node 24.19：`npm run check` 通过；`npm test` **177/177 通过**。
- Linux `node:24-alpine`：`npm run test:linux` **177/177 通过**。
- 真实 WhaleLife 镜像（`docker.lan/whalelife:latest`，0.1.25）：`npm run test:docker` 通过，验证了：
  - 父插件 `channels-hub`、子插件 `channels-hub/qq`、假 `omni`（听说读写）可选服务插件同时 `active`；
  - 子插件通过纯数据 RPC 调用父插件 `channels-hub` 服务（`policy` / `ingest` / `submit` / `prepareOutbound` / `reportAdapter`）；
  - 父插件总览收到 `hub-qq` 适配器上报（账号、在线状态、身份）；
  - **Phase 1 文本**：被屏蔽关键词与非白名单私聊不触发模型/发送；允许的 `ping` 走完 假模型 → 宿主 → `adapter.send` → OneBot 文本回复 `pong`；
  - 子插件的旧版单账号扁平 QQ 配置自动迁移为 `accounts` 列表（账号 ID=`123456`）；
  - 父插件设置页保存策略（`permission: off→ask`、`ttsMode: off→voice_only`、`persona: active→work`）后广播 `policy-changed`，子插件刷新 permission 并按固定人格 `work` 重注册适配器；
  - 宿主使用第二人格 `work` 的提示词（暗号 `PERSONA-WORK-2026`）进入后续模型上下文，验证多人格路由真实生效；
  - **Phase 2 音频/文件 + ASR/TTS**：QQ 语音事件走 `collect/submit` 两阶段，父插件调用假 `omni.transcribe` 把转写文本送入模型上下文；QQ 文本文件事件由子插件收集字节、父插件把原始文件缓存到 `data/media/`，只把 `【文本文件已缓存：note.txt】` + 缓存路径送入模型上下文（不展开正文、不调用假 `omni.read`）；`voice_only` 下父插件调用假 `omni.synthesize`，子插件用 OneBot `record` 段发出合成语音（两次回复均为 record，无文本）；
  - 多账号重建：通过 QQ 子插件设置 API 保存 v2 `accounts` 列表（主账号 `123456` 在线 + 第二账号 `qq-alt` 停用），子插件重建后两账号并存，父插件总览同时显示 `123456`（online）与 `qq-alt`（disabled），v2 配置正确落盘；
  - 父子配置正确落盘，宿主日志无 `ERROR`。
- 飞书、Telegram、Discord、QQ 官方机器人、钉钉、KOOK 目前用协议级替身验证了长连接/轮询/帧解析、消息与附件归一化、两阶段收集、视频下载、图片/语音/文件出站与令牌脱敏，**尚未用真实平台账号做联网验收**；QQ 端到端也只用了假 OneBot 服务与假 omni 插件，真实 SnowLuma/真实 QQ 账号/真实 omni 服务尚未在本轮测试。上线前请先用测试账号在对应平台逐项验证（尤其是 QQ 官方语音 SILK 格式限制、钉钉机器人模板权限与 KOOK 机器人频道权限）。
