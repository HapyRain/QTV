import { describe, expect, it } from 'vitest';
import { BodyTooLargeError, readJsonCapped, readTextCapped } from './api-guard';

function makeStreamRequest(chunks: Uint8Array[], headers?: Record<string, string>) {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled < chunks.length) {
        controller.enqueue(chunks[pulled++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request('http://localhost/api/test', {
    method: 'POST',
    headers,
    body: stream,
    // Node undici 要求 ReadableStream body 传 duplex: 'half'
    duplex: 'half',
  } as RequestInit);
  return { req, getPulled: () => pulled, isCancelled: () => cancelled };
}

describe('readTextCapped / readJsonCapped', () => {
  it('正常解析上限内的 JSON（含多字节 UTF-8）', async () => {
    const payload = JSON.stringify({ password: '密码测试' });
    const bytes = new TextEncoder().encode(payload);
    // 刻意按单字节切分多字节 UTF-8，验证流式 TextDecoder 不破坏字符边界
    const chunks = Array.from(bytes, (b) => new Uint8Array([b]));
    const { req } = makeStreamRequest(chunks);
    const parsed = await readJsonCapped<{ password: string }>(req, bytes.byteLength);
    expect(parsed).toEqual({ password: '密码测试' });
  });

  it('无 Content-Length（chunked）超限时流式中止，不缓冲后续分片', async () => {
    const chunk = new Uint8Array(64).fill(0x61); // 64B 'a'
    const chunks = Array.from({ length: 100 }, () => chunk); // 总计 6400B
    const { req, getPulled, isCancelled } = makeStreamRequest(chunks);

    await expect(readTextCapped(req, 128)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(isCancelled()).toBe(true);
    // 超过 128B（第 3 块 = 192B）即中止，远小于全部 100 块
    expect(getPulled()).toBeLessThan(10);
  });

  it('Content-Length 虚报偏小时仍按实际字节流中止', async () => {
    const chunks = [new Uint8Array(50).fill(0x61), new Uint8Array(50).fill(0x62), new Uint8Array(50).fill(0x63)];
    const { req, isCancelled } = makeStreamRequest(chunks, { 'content-length': '10' });

    await expect(readTextCapped(req, 80)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(isCancelled()).toBe(true);
  });

  it('Content-Length 超限时直接拒绝并取消 body，不触发读取', async () => {
    const chunks = [new Uint8Array(32).fill(0x61)];
    const { req, getPulled, isCancelled } = makeStreamRequest(chunks, { 'content-length': '9999' });

    await expect(readTextCapped(req, 128)).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(isCancelled()).toBe(true);
    expect(getPulled()).toBeLessThanOrEqual(1);
  });

  it('按 UTF-8 字节数而非 UTF-16 字符数计量上限', async () => {
    // 10 个中文字符：JS .length === 10，但 UTF-8 占 30 字节
    const text = '中'.repeat(10);
    const req = new Request('http://localhost/api/test', {
      method: 'POST',
      body: JSON.stringify({ p: text }),
    });
    // JSON 字符串字符数 < 25，但 UTF-8 字节数 = 38 > 25
    await expect(readJsonCapped(req, 25)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});
