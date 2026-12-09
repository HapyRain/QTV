import { NextResponse } from 'next/server';
import { isPasswordConfigured, sessionFromCookieHeader } from './auth';

/** API Route 共享守卫：未配置密码返回 503，未登录返回 401 */
export function guardRequest(req: Request): NextResponse | null {
  if (!isPasswordConfigured()) {
    return NextResponse.json(
      { error: '服务器未设置 PASSWORD 环境变量' },
      { status: 503 }
    );
  }
  if (!sessionFromCookieHeader(req.headers.get('cookie'))) {
    return NextResponse.json({ error: '未登录' }, { status: 401 });
  }
  return null;
}

export function jsonError(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status });
}

export class BodyTooLargeError extends Error {
  constructor() {
    super('请求体过大');
  }
}

/**
 * 流式带上限读取请求体文本：
 * - 先按 Content-Length 快速拒绝；
 * - 对 chunked 传输或缺失/偏小的 Content-Length，逐块读取 req.body 并累计 UTF-8 字节数，
 *   一旦超限立即 cancel 上游流并抛出 BodyTooLargeError，避免 `req.text()` 先把大 body 全部缓冲进内存。
 */
export async function readTextCapped(req: Request, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const rawLen = req.headers.get('content-length');
  if (rawLen !== null) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await req.body?.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
  }

  if (req.body) {
    const reader = req.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parts: string[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new BodyTooLargeError();
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
      return parts.join('');
    } finally {
      reader.releaseLock();
    }
  }

  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new BodyTooLargeError();
  return text;
}

/**
 * 带上限读取 JSON 请求体。
 * Next.js Route Handler 没有默认 body 上限，`req.json()` / `req.text()` 会先把整个 body 读进内存；
 * 未登录的 /api/auth 与批量源接口都能被大 body 直接打爆。默认 2MB 足够所有业务请求。
 */
export async function readJsonCapped<T>(req: Request, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const text = await readTextCapped(req, maxBytes);
  return JSON.parse(text) as T;
}
