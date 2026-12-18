/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 飞书长连接 pbbp2.Frame 的最小 protobuf 编解码（零依赖）。
 * 字段号与 lark-oapi 的 pbbp2_pb2.py 一致：
 *   Frame: 1 SeqID(uint64) 2 LogID(uint64) 3 service(int32) 4 method(int32)
 *          5 headers(repeated Header) 6 payload_encoding(string) 7 payload_type(string)
 *          8 payload(bytes) 9 LogIDNew(string)
 *   Header: 1 key(string) 2 value(string)
 */

export type FrameHeader = { key: string; value: string };

export type Frame = {
  seqId: number;
  logId: number;
  service: number;
  method: number;
  headers: FrameHeader[];
  payloadEncoding: string;
  payloadType: string;
  payload: Uint8Array;
  logIdNew: string;
};

export type FrameInput = {
  seqId?: number;
  logId?: number;
  service?: number;
  method: number;
  headers?: FrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function writeVarint(out: number[], value: number | bigint): void {
  let current = BigInt(Math.max(0, Math.trunc(Number(value ?? 0))));
  if (current < 0n) current = 0n;
  while (current >= 0x80n) {
    out.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  out.push(Number(current));
}

function writeTag(out: number[], field: number, wire: number): void {
  writeVarint(out, (field << 3) | wire);
}

function writeBytes(out: number[], field: number, bytes: Uint8Array): void {
  writeTag(out, field, 2);
  writeVarint(out, bytes.length);
  for (const byte of bytes) out.push(byte);
}

function writeString(out: number[], field: number, value: string): void {
  if (!value) return;
  writeBytes(out, field, textEncoder.encode(value));
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let index = offset;
  while (index < bytes.length && shift < 70n) {
    const byte = bytes[index];
    index += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: index };
    shift += 7n;
  }
  throw new Error("无效的 protobuf varint");
}

function readBytes(bytes: Uint8Array, offset: number): { value: Uint8Array; next: number } {
  const length = readVarint(bytes, offset);
  const size = Number(length.value);
  if (!Number.isSafeInteger(size) || size < 0 || length.next + size > bytes.length) throw new Error("无效的 protobuf 长度");
  return { value: bytes.subarray(length.next, length.next + size), next: length.next + size };
}

function toNumber(value: bigint): number {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Number(value & 0xffffffffn);
}

export function encodeFrame(input: FrameInput): Uint8Array {
  const out: number[] = [];
  // proto2 required 字段始终写入，即使值为 0。
  writeTag(out, 1, 0); writeVarint(out, input.seqId ?? 0);
  writeTag(out, 2, 0); writeVarint(out, input.logId ?? 0);
  writeTag(out, 3, 0); writeVarint(out, input.service ?? 0);
  writeTag(out, 4, 0); writeVarint(out, input.method ?? 0);
  for (const header of input.headers ?? []) {
    const encoded: number[] = [];
    writeString(encoded, 1, String(header.key ?? ""));
    writeString(encoded, 2, String(header.value ?? ""));
    writeBytes(out, 5, Uint8Array.from(encoded));
  }
  writeString(out, 6, input.payloadEncoding ?? "");
  writeString(out, 7, input.payloadType ?? "");
  if (input.payload && input.payload.length) writeBytes(out, 8, input.payload);
  writeString(out, 9, input.logIdNew ?? "");
  return Uint8Array.from(out);
}

function decodeHeader(bytes: Uint8Array): FrameHeader {
  let offset = 0;
  let key = "";
  let value = "";
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    offset = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 2) {
      const item = readBytes(bytes, offset);
      offset = item.next;
      if (field === 1) key = textDecoder.decode(item.value);
      else if (field === 2) value = textDecoder.decode(item.value);
    } else if (wire === 0) {
      offset = readVarint(bytes, offset).next;
    } else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else throw new Error("不支持的 protobuf wire type：" + wire);
  }
  return { key, value };
}

export function decodeFrame(bytes: Uint8Array): Frame {
  const frame: Frame = {
    seqId: 0, logId: 0, service: 0, method: 0,
    headers: [], payloadEncoding: "", payloadType: "", payload: new Uint8Array(0), logIdNew: "",
  };
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    offset = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 0) {
      const value = readVarint(bytes, offset);
      offset = value.next;
      if (field === 1) frame.seqId = toNumber(value.value);
      else if (field === 2) frame.logId = toNumber(value.value);
      else if (field === 3) frame.service = toNumber(value.value);
      else if (field === 4) frame.method = toNumber(value.value);
    } else if (wire === 2) {
      const item = readBytes(bytes, offset);
      offset = item.next;
      if (field === 5) frame.headers.push(decodeHeader(item.value));
      else if (field === 6) frame.payloadEncoding = textDecoder.decode(item.value);
      else if (field === 7) frame.payloadType = textDecoder.decode(item.value);
      else if (field === 8) frame.payload = item.value.slice();
      else if (field === 9) frame.logIdNew = textDecoder.decode(item.value);
    } else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else throw new Error("不支持的 protobuf wire type：" + wire);
  }
  return frame;
}

export function headerValue(frame: Frame, key: string): string {
  return frame.headers.find((header) => header.key === key)?.value ?? "";
}
