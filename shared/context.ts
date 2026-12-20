/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 只声明插件真正用到的宿主公开契约（结构化类型），不引用主干内部模块，
 * 方便独立 TypeScript 检查和单元测试替身。
 */
import type { HubImage, Permission, SenderProfile } from "./contract.ts";

export type Logger = {
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
};

export type PageHandler = (req: any, res: any, context: { signal: AbortSignal }) => unknown | Promise<unknown>;

export type HostIncomingMessage = {
  peer: string;
  sender: string;
  senderProfile?: SenderProfile;
  messageId: string;
  text: string;
  images?: HubImage[];
};

export type HostOutgoingMessage = {
  channel: string;
  account: string;
  peer: string;
  sessionId: string;
  text: string;
  deliveryId: string;
  replyTo?: string;
  transient?: true;
  reasoning?: string;
};

export type HostChannelAdapter = {
  id: string;
  name?: string;
  account: string;
  persona?: string;
  personaMode?: "active";
  receiveReplyReasoning?: boolean;
  permission?: Permission;
  send(message: HostOutgoingMessage, options: { signal: AbortSignal }): Promise<void>;
};

export type HostChannelRebindOptions = { expectedSessionId: string | null; sessionId?: string };
export type HostChannelRouteContext = { id?: string };

export type HostChannelHandle = {
  readonly supportsImageInput?: true;
  readonly supportsSenderProfile?: true;
  receive(message: HostIncomingMessage, options?: { signal?: AbortSignal }): Promise<any>;
  dispose(): void;
  /** 可选：把该 peer 的路由首次绑定到已有会话（宿主渠道公开接口；旧宿主可能没有）。 */
  bind?(peer: string, sessionId: string): Promise<string>;
  /** 可选：显式把该 peer 的已有路由迁移到别的会话，必须带预期旧会话 ID。 */
  rebind?(peer: string, options: HostChannelRebindOptions): Promise<string>;
  /** 可选：读取该 peer 当前绑定的上下文（含会话 ID）。 */
  context?(peer: string): Promise<HostChannelRouteContext | null | undefined>;
};

/** 宿主会话服务的只读部分（用于跟随当前会话）；旧宿主可能没有。 */
export type HostSessionsService = {
  current?(): Promise<string>;
  list?(): Promise<Array<{ id?: string }>>;
};

export type ChannelService = {
  readonly supportsActivePersona?: true;
  register(adapter: HostChannelAdapter): HostChannelHandle;
};

export type OptionalService<T> = {
  service: T;
  signal: AbortSignal;
  effect(fn: () => any): any;
};

export type ConfigService = {
  read<T = Record<string, unknown>>(file?: string): Promise<T>;
  save<T>(file: string, value: T): Promise<void>;
};

export type BaseContext = {
  apiVersion: string;
  logger: Logger;
  signal: AbortSignal;
  config: ConfigService;
  web: {
    page(path: string, handler: PageHandler, entry?: { title: string; settings?: boolean; navigation?: boolean }): () => void;
    api(path: string, handler: PageHandler): () => void;
  };
  tools: {
    register(tool: {
      name: string;
      description: string;
      schema: Record<string, unknown>;
      danger?: "safe" | "ask" | "full";
      run(args: any, session?: any): unknown;
    }): () => void;
  };
  provide(name: string, value: unknown): void;
  /** 宿主公开的人格列表（只读）；用于渠道/账号级人格路由下拉与保存校验。 */
  personas?: { list(): Promise<Array<{ id: string; name?: string }>> };
  /** 宿主会话服务（可选）：跟随当前会话时读取 Web 共享的 current_session。 */
  sessions?: HostSessionsService;
  /** 读取其他插件提供的服务；strict=false 时缺失返回 undefined。 */
  get<T = any>(name: string, strict?: boolean): T | undefined;
  /** 可选服务订阅（旧宿主可能没有）：用于 omni（听说读写）等 ASR、TTS、文件视频读取提供者。 */
  optional?<T = any>(name: string, listener: (binding: OptionalService<T> | undefined) => unknown): () => void;
  on(event: string, handler: (payload: any) => unknown | Promise<unknown>): () => void;
  emit(event: string, payload: unknown): void;
  effect<T>(fn: () => T): T;
};

export type ChannelChildContext = BaseContext & { channels: ChannelService };
