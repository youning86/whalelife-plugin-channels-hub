/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_FILE_PATTERN, MediaCache } from "../src/media-cache.ts";

const enc = (text: string) => new TextEncoder().encode(text);

test("MediaCache：安全文件名落盘并返回绝对路径；过滤路径穿越/控制字符并保留扩展名", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-cache-test-"));
  let now = 1_700_000_000_000;
  const cache = new MediaCache({ dir, now: () => now });
  const saved = await cache.save({ bytes: enc("hello"), filename: "../../etc/笔记\\a:b?.md", mime: "text/markdown" });
  assert.ok(saved.path.startsWith(dir));
  assert.equal(saved.bytes, 5);
  const base = saved.path.split(/[\\/]/).pop()!;
  assert.match(base, CACHE_FILE_PATTERN);
  assert.ok(base.endsWith(".md"), "保留扩展名：" + base);
  assert.equal(base.includes(".."), false);
  assert.equal(base.includes(":"), false);
  assert.equal(await readFile(saved.path, "utf8"), "hello");
  const noName = await cache.save({ bytes: enc("x"), filename: "" });
  assert.match(noName.path.split(/[\\/]/).pop()!, /-file\.bin$/);
  await assert.rejects(() => cache.save({ bytes: new Uint8Array(0), filename: "a.txt" }), /缓存内容为空/);
  assert.equal(cache.ttlMs, 7 * 24 * 60 * 60 * 1000, "默认缓存保留 7 天");
  assert.equal(cache.maxFileBytes, 16 * 1024 * 1024, "默认单个缓存文件上限 16 MiB");
});

test("MediaCache：单个文件超过上限直接不保存；configure 可动态调整保留天数与单文件上限", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-cache-limit-"));
  let now = 1_700_000_000_000;
  const cache = new MediaCache({ dir, now: () => now });
  cache.configure({ maxFileBytes: 1024, ttlMs: 60_000 });
  const before = await readdir(dir);
  await assert.rejects(() => cache.save({ bytes: new Uint8Array(1025), filename: "big.txt" }), /超过缓存大小上限 1024 字节，不保存/);
  assert.deepEqual(await readdir(dir), before, "超限文件不落盘");
  const ok = await cache.save({ bytes: new Uint8Array(1024), filename: "fit.txt" });
  assert.equal(ok.bytes, 1024);
  assert.equal((await readdir(dir)).length, 1);
  now += 61_000;
  cache.configure({ ttlMs: 60_000 });
  const second = await cache.save({ bytes: enc("new"), filename: "new.txt" });
  const names = await readdir(dir);
  assert.equal(names.includes(ok.path.split(/[\\/]/).pop()!), false, "configure 后的新 TTL 生效");
  assert.equal(names.includes(second.path.split(/[\\/]/).pop()!), true);
});

test("MediaCache：默认保留 7 天，未过期不清理、超过 7 天后自动清理", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-cache-ttl7-"));
  let now = 1_700_000_000_000;
  const cache = new MediaCache({ dir, now: () => now });
  const first = await cache.save({ bytes: enc("day1"), filename: "a.txt" });
  now += 6 * 24 * 60 * 60 * 1000 + 23 * 60 * 60 * 1000;
  const second = await cache.save({ bytes: enc("day7"), filename: "b.txt" });
  let names = await readdir(dir);
  assert.equal(names.includes(first.path.split(/[\\/]/).pop()!), true, "6 天 23 小时未过期");
  now += 2 * 60 * 60 * 1000;
  const third = await cache.save({ bytes: enc("day7+2h"), filename: "c.txt" });
  names = await readdir(dir);
  assert.equal(names.includes(first.path.split(/[\\/]/).pop()!), false, "超过 7 天的缓存被清理");
  assert.equal(names.includes(second.path.split(/[\\/]/).pop()!), true);
  assert.equal(names.includes(third.path.split(/[\\/]/).pop()!), true);
});

test("MediaCache.prune：按 TTL / 最大文件数 / 总字节清理自己命名的旧文件，不动其它文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-cache-prune-"));
  let now = Date.now();
  const cache = new MediaCache({ dir, now: () => now, ttlMs: 60_000, maxFiles: 2, maxBytes: 1024 * 1024 });
  const userFile = join(dir, "keep-me.txt");
  await writeFile(userFile, "user");
  const first = await cache.save({ bytes: enc("1111"), filename: "a.txt" });
  now += 50_000;
  const second = await cache.save({ bytes: enc("2222"), filename: "b.txt" });
  now += 50_000;
  const third = await cache.save({ bytes: enc("3333"), filename: "c.txt" });
  // 第三次保存后：first 已超过 60s TTL 被删；最多 2 个文件（second/third 保留）
  assert.equal((await readdir(dir)).includes(userFile.split(/[\\/]/).pop()!), true, "不删除非缓存文件");
  let names = await readdir(dir);
  assert.equal(names.includes(first.path.split(/[\\/]/).pop()!), false, "过期文件被清理");
  assert.equal(names.includes(second.path.split(/[\\/]/).pop()!), true);
  assert.equal(names.includes(third.path.split(/[\\/]/).pop()!), true);
  // 再写入一个：文件数超过 2 → 清理最旧的 second
  now += 10_000;
  const fourth = await cache.save({ bytes: enc("4444"), filename: "d.txt" });
  names = await readdir(dir);
  assert.equal(names.includes(second.path.split(/[\\/]/).pop()!), false, "超过 maxFiles 时清理最旧");
  assert.equal(names.includes(third.path.split(/[\\/]/).pop()!), true);
  assert.equal(names.includes(fourth.path.split(/[\\/]/).pop()!), true);
  assert.equal(names.includes("keep-me.txt"), true);
});
