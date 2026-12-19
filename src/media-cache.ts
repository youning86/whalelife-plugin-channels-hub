/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 未处理媒体缓存：当「听说读写」（omni）插件不可用或调用失败时，
 * 把收到的音频/文件/视频/图片原始字节落盘到本插件 data/media/，把绝对路径交给模型。
 *   - 文件名带时间戳 + 随机串前缀，过滤路径分隔符/控制字符，禁止目录穿越；
 *   - 只清理本缓存自己命名的文件（时间戳-随机串-原名），不碰目录中的其它文件；
 *   - 默认保留 7 天（可由设置调整），单个缓存文件默认最大 16 MiB（超过直接不保存）；
 *   - 另设兜底上限 500 个文件 / 256 MiB，每次写入后按时间从旧到新清理。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MEDIA_CACHE_DIR = fileURLToPath(new URL("../data/media/", import.meta.url));
export const CACHE_FILE_PATTERN = /^\d{14}-[a-f0-9]{8}-.+$/;
export const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_CACHE_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_CACHE_FILE_BYTES = 64 * 1024 * 1024;

function stampTime(name: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/.exec(name);
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
  return Number.isFinite(time) ? time : null;
}

export type MediaCacheSaveInput = { bytes: Uint8Array; filename?: string; mime?: string };
export type MediaCacheSaveResult = { path: string; bytes: number };

export type MediaCacheOptions = {
  dir?: string;
  ttlMs?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  maxBytes?: number;
  now?: () => number;
};

export type MediaCacheConfig = Pick<MediaCacheOptions, "ttlMs" | "maxFileBytes" | "maxFiles" | "maxBytes">;

function safeCacheName(value: unknown): string {
  let name = typeof value === "string" ? value : "";
  name = name.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, " ").replace(/\s+/g, " ").trim();
  name = name.replace(/^\.+/, "").trim();
  if (!name) name = "file.bin";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot >= name.length - 16) {
    const stem = name.slice(0, dot).slice(0, 80) || "file";
    const ext = name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
    return ext ? stem + "." + ext : stem;
  }
  return name.slice(0, 80) || "file.bin";
}

export class MediaCache {
  readonly dir: string;
  ttlMs: number;
  maxFileBytes: number;
  maxFiles: number;
  maxBytes: number;
  #now: () => number;
  #pruneChain: Promise<void> = Promise.resolve();

  constructor(options: MediaCacheOptions = {}) {
    this.dir = resolve(options.dir ?? DEFAULT_MEDIA_CACHE_DIR);
    this.ttlMs = DEFAULT_CACHE_TTL_MS;
    this.maxFileBytes = DEFAULT_CACHE_MAX_FILE_BYTES;
    this.maxFiles = 500;
    this.maxBytes = 256 * 1024 * 1024;
    this.configure(options);
    this.#now = options.now ?? Date.now;
  }

  /** 运行时更新保留天数/单文件上限等缓存策略（保存设置后立即生效）。 */
  configure(options: MediaCacheConfig = {}): void {
    if (options.ttlMs !== undefined) this.ttlMs = Math.max(60_000, Math.round(options.ttlMs));
    if (options.maxFileBytes !== undefined) this.maxFileBytes = Math.min(MAX_CACHE_FILE_BYTES, Math.max(1024, Math.round(options.maxFileBytes)));
    if (options.maxFiles !== undefined) this.maxFiles = Math.max(1, Math.round(options.maxFiles));
    if (options.maxBytes !== undefined) this.maxBytes = Math.max(1024 * 1024, Math.round(options.maxBytes));
  }

  async save(input: MediaCacheSaveInput): Promise<MediaCacheSaveResult> {
    const bytes = input?.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error("缓存内容为空");
    if (bytes.length > this.maxFileBytes) {
      throw new Error(`文件 ${bytes.length} 字节，超过缓存大小上限 ${this.maxFileBytes} 字节，不保存`);
    }
    await mkdir(this.dir, { recursive: true });
    const now = this.#now();
    const stamp = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const random = randomBytes(4).toString("hex");
    const name = stamp + "-" + random + "-" + safeCacheName(input.filename);
    const full = join(this.dir, name);
    await writeFile(full, bytes, { mode: 0o600 });
    // 串行清理，避免并发写入时同时扫描/删除；清理失败不影响本次缓存结果。
    this.#pruneChain = this.#pruneChain.then(async () => { await this.prune().catch(() => undefined); });
    await this.#pruneChain;
    return { path: full, bytes: bytes.length };
  }

  async prune(): Promise<{ removed: number; bytes: number }> {
    const now = this.#now();
    let names: string[];
    try { names = await readdir(this.dir); }
    catch { return { removed: 0, bytes: 0 }; }
    const entries: Array<{ path: string; at: number; size: number }> = [];
    for (const name of names) {
      if (!CACHE_FILE_PATTERN.test(name)) continue;
      try {
        const info = await stat(join(this.dir, name));
        if (!info.isFile()) continue;
        entries.push({ path: join(this.dir, name), at: stampTime(name) ?? info.mtimeMs, size: info.size });
      } catch { /* 文件可能已被并发清理 */ }
    }
    entries.sort((a, b) => a.at - b.at);
    let totalBytes = entries.reduce((sum, item) => sum + item.size, 0);
    let removed = 0;
    let freed = 0;
    let remaining = entries.length;
    for (const entry of entries) {
      const expired = now - entry.at > this.ttlMs;
      const tooMany = remaining > this.maxFiles;
      const tooBig = totalBytes > this.maxBytes;
      if (!expired && !tooMany && !tooBig) break;
      try {
        await unlink(entry.path);
        removed += 1;
        freed += entry.size;
        remaining -= 1;
        totalBytes -= entry.size;
      } catch { /* 忽略 */ }
    }
    return { removed, bytes: freed };
  }
}
